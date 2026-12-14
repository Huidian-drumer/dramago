"""Render a local storyboard MP4 from DramaGo shot timings, still frames and Windows Mandarin voices.

Requires Python 3, Pillow, FFmpeg with libx264, and installed SAPI OneCore voice tokens.
Use --shot H05=frame.png repeatedly, in playback order, and --voice C02=Huihui.
Only reads project.json from the supplied ZIP. No network or provider calls.
"""

import argparse
import array
import json
import math
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import wave
import zipfile

from PIL import Image, ImageDraw, ImageFont, ImageOps


WIDTH, HEIGHT, FPS = 1080, 1920, 24


def mappings(pairs):
    result = {}
    for pair in pairs:
        key, sep, value = pair.partition("=")
        if not sep or not key or not value or key in result:
            raise ValueError(f"Expected one distinct ID=value per entry: {pair}")
        result[key] = value
    return result


def speak(text, voice, target):
    # Use the existing OneCore registry entry as a COM token, without copying or changing registry keys.
    if not re.fullmatch(r"[A-Za-z0-9_]+", voice):
        raise ValueError("Invalid Windows voice token")
    env = dict(os.environ, DG_PREVIEW_TEXT=text, DG_PREVIEW_VOICE=voice, DG_PREVIEW_WAV=str(target))
    command = r"""
$ErrorActionPreference='Stop'
$token=New-Object -ComObject SAPI.SpObjectToken
$token.SetId('HKEY_LOCAL_MACHINE\SOFTWARE\Microsoft\Speech_OneCore\Voices\Tokens\MSTTS_V110_zhCN_'+$env:DG_PREVIEW_VOICE+'M')
$speaker=New-Object -ComObject SAPI.SpVoice
$speaker.Voice=$token
$sink=New-Object -ComObject SAPI.SpFileStream
$sink.Open($env:DG_PREVIEW_WAV,3,$false)
try { $speaker.AudioOutputStream=$sink; $speaker.Speak($env:DG_PREVIEW_TEXT,16) | Out-Null }
finally { $sink.Close() }
"""
    subprocess.run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", command], env=env, check=True)


def normalized_speech(path):
    with wave.open(str(path), "rb") as source:
        if source.getsampwidth() != 2 or source.getnchannels() != 1:
            raise ValueError("SAPI output must be 16-bit mono PCM")
        rate = source.getframerate()
        samples = array.array("h", source.readframes(source.getnframes()))
    block = max(1, rate // 100)
    active = [start for start in range(0, len(samples), block)
              if max((abs(s) for s in samples[start:start + block]), default=0) > 110]
    if not active:
        raise ValueError("Speech synthesis returned silence")
    samples = samples[max(0, active[0] - 2 * block):active[-1] + 4 * block]
    rms = math.sqrt(sum(s * s for s in samples) / len(samples))
    gain = min(32767 * 10 ** (-18 / 20) / rms, 27000 / max(abs(s) for s in samples))
    return rate, array.array("h", (round(s * gain) for s in samples))


def subtitle(text, font_path, filename):
    layer = Image.new("RGBA", (WIDTH, HEIGHT))
    drawing = ImageDraw.Draw(layer)
    font = ImageFont.truetype(str(font_path), 55)
    lines, line = [], ""
    for char in text:
        if line and drawing.textlength(line + char, font=font) > WIDTH * 0.85:
            lines.append(line)
            line = ""
        line += char
    lines.append(line)
    if len(lines) > 3:
        raise ValueError(f"Dialogue is too long for a single subtitle: {text}")
    for index, line in enumerate(lines):
        y = int(HEIGHT * 0.85) - (len(lines) - 1 - index) * 78
        drawing.text((WIDTH // 2 + 1, y + 3), line, font=font, anchor="mm",
                     fill=(0, 0, 0, 160), stroke_width=4, stroke_fill=(0, 0, 0, 150))
        drawing.text((WIDTH // 2, y), line, font=font, anchor="mm", fill=(247, 245, 237),
                     stroke_width=2, stroke_fill=(43, 37, 32, 245))
    layer.save(filename)


def render(args, folder):
    with zipfile.ZipFile(args.project) as pack:
        entry = pack.getinfo("project.json")
        if entry.file_size > 4_000_000:
            raise ValueError("Oversized project.json")
        project = json.loads(pack.read(entry).decode("utf-8-sig"))
    shots = {shot["id"]: shot for shot in project["shots"]}
    dialogues = {line["id"]: line for line in project["dialogue"]}
    voices = mappings(args.voice)
    planned = [(shots[key], Path(path)) for key, path in mappings(args.shot).items()]
    total_frames = sum(round((s["out_ms"] - s["in_ms"]) * FPS / 1000) for s, _ in planned)
    sample_rate = 22050
    soundtrack = array.array("h", [0]) * round(total_frames * sample_rate / FPS)
    inputs, filters, labels = [], [], []
    input_index = frame_offset = 0
    for shot_index, (shot, still) in enumerate(planned):
        frames = round((shot["out_ms"] - shot["in_ms"]) * FPS / 1000)
        if frames < 1:
            raise ValueError(f"Invalid shot length: {shot['id']}")
        prepared = folder / f"shot{shot_index}.png"
        with Image.open(still) as source:
            ImageOps.fit(source.convert("RGB"), (WIDTH, HEIGHT), Image.Resampling.LANCZOS).save(prepared)
        inputs.extend(["-i", str(prepared)])
        label = f"base{shot_index}"
        fixed = "固定" in shot.get("framing", "")
        z = "1" if fixed else f"1+0.025*on/{max(1, frames-1)}"
        filters.append(f"[{input_index}:v]scale=2160:3840,zoompan=z='{z}'"
                       f":x='iw/2-iw/zoom/2':y='ih/2-ih/zoom/2':d={frames}:s={WIDTH}x{HEIGHT}"
                       f":fps={FPS},setsar=1[{label}]")
        input_index += 1
        previous_end = 0
        for line_index, line_id in enumerate(shot["dialogue_ids"]):
            line = dialogues[line_id]
            offset = (line["in_ms"] - shot["in_ms"]) / 1000
            available = (line["out_ms"] - line["in_ms"]) / 1000
            if offset < previous_end or available <= 0 or line["out_ms"] > shot["out_ms"]:
                raise ValueError(f"Invalid or overlapping dialogue timing: {line_id}")
            path = folder / f"speech{shot_index}-{line_index}.wav"
            speak(line["text"], voices[line["character_id"]], path)
            rate, speech = normalized_speech(path)
            if rate != sample_rate:
                raise ValueError(f"Unexpected Windows speech sample rate: {rate}")
            # Preserve the performed line if it fits. For tighter timings, change tempo without shifting pitch.
            if len(speech) / rate > available:
                speed = len(speech) / (rate * available)
                if speed > 1.5:
                    raise ValueError(f"Speech needs more time in {line_id}; adjust the project timings")
                result = subprocess.run([args.ffmpeg, "-v", "error", "-f", "s16le", "-ar", str(rate),
                                         "-ac", "1", "-i", "pipe:0", "-af", f"atempo={speed:.6f}",
                                         "-f", "s16le", "pipe:1"], input=speech.tobytes(), capture_output=True, check=True)
                speech = array.array("h", result.stdout)[:round(available * rate)]
            start = round((frame_offset / FPS + offset) * rate)
            soundtrack[start:start + len(speech)] = speech
            previous_end = offset + available
            end = offset + min(available, len(speech) / rate + 0.18)
            caption = folder / f"caption{shot_index}-{line_index}.png"
            subtitle(line["text"], args.font, caption)
            inputs.extend(["-i", str(caption)])
            next_label = f"sub{shot_index}_{line_index}"
            filters.append(f"[{label}][{input_index}:v]overlay=enable='between(t,{offset:.3f},{end:.3f})'[{next_label}]")
            label = next_label
            input_index += 1
        labels.append(f"[{label}]")
        frame_offset += frames
    audio_path = folder / "dialogue.wav"
    with wave.open(str(audio_path), "wb") as audio:
        audio.setparams((1, 2, sample_rate, len(soundtrack), "NONE", "not compressed"))
        audio.writeframes(soundtrack.tobytes())
    filters.append("".join(labels) + f"concat=n={len(labels)}:v=1:a=0[video]")
    encoded = folder / "preview.mp4"
    subprocess.run([args.ffmpeg, "-nostdin", "-v", "error", "-y", *inputs, "-i", str(audio_path),
                    "-filter_complex", ";".join(filters), "-map", "[video]", "-map", f"{input_index}:a",
                    "-c:v", "libx264", "-preset", "fast", "-crf", "19", "-pix_fmt", "yuv420p", "-c:a", "aac",
                    "-ar", "48000", "-b:a", "144k", "-movflags", "+faststart", str(encoded)], check=True)
    os.replace(encoded, args.output)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--project", type=Path, required=True)
    parser.add_argument("--shot", action="append", required=True, help="shot-id=reference-image, in playback order")
    parser.add_argument("--voice", action="append", required=True, help="character-id=installed Chinese OneCore voice, e.g. C01=Yaoyao")
    parser.add_argument("--ffmpeg", default=shutil.which("ffmpeg") or "ffmpeg")
    parser.add_argument("--font", type=Path, default=Path(os.environ.get("WINDIR", "C:/Windows")) / "Fonts/msyh.ttc")
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    args.output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=args.output.parent, prefix=".animatic-") as folder:
        render(args, Path(folder))


if __name__ == "__main__":
    main()
