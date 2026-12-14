"""Finish a downloaded, voiced sample using its edit.json and UTF-8 SRT. No network calls."""

import argparse
from fractions import Fraction
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile


def decoded_duration(ffmpeg, video, stream):
    proc = subprocess.run([ffmpeg, "-v", "error", "-xerror", "-nostdin", "-protocol_whitelist", "file",
                           "-f", "mov", "-i", str(video),
                           "-map", f"0:{stream}:0", "-f", "null", "-", "-nostats", "-progress", "pipe:1"],
                          capture_output=True, text=True, errors="replace")
    times = re.findall(r"^out_time_us=(\d+)$", proc.stdout, re.M)
    if proc.returncode or not times:
        kind = "音频" if stream == "a" else "视频"
        raise ValueError(f"无法解码{kind}轨道: {video.name}")
    return int(times[-1])


def checked_captions(edit, source, duration_ms):
    text = source.read_text(encoding="utf-8-sig").strip()
    blocks = re.split(r"\n[ \t]*\n", text) if text else []
    expected = [cue["text"] for shot in edit["timeline"] for cue in shot["cues"]]
    if len(blocks) != len(expected):
        raise ValueError("字幕数量与制作单不符")
    stamp = r"(\d{2}):([0-5]\d):([0-5]\d),(\d{3})"
    def time_ms(h, m, s, ms):
        return ((int(h) * 60 + int(m)) * 60 + int(s)) * 1000 + int(ms)
    previous = 0
    for block, original in zip(blocks, expected):
        lines = block.splitlines()
        match = re.fullmatch(stamp + " --> " + stamp, lines[1]) if len(lines) >= 3 else None
        if not match or not lines[0].isdigit() or "".join(lines[2:]) != original.replace("\n", ""):
            raise ValueError("字幕内容与制作单不符")
        start, end = time_ms(*match.groups()[:4]), time_ms(*match.groups()[4:])
        if not previous <= start < end <= duration_ms:
            raise ValueError("字幕时间重叠或越界")
        previous = end
    return text


def finish(args):
    edit = json.loads(args.edit.read_text(encoding="utf-8-sig"))
    ms = edit["edit_duration_ms"]
    if edit.get("format") != "dramago-sample-edit-v1" or type(ms) is not int or not 0 < ms <= 15_000:
        raise ValueError("无法识别的制作单或样片时长")
    captions = checked_captions(edit, args.subtitles, ms)
    output, source = args.output.resolve(), args.input.resolve(strict=True)
    if output.suffix.lower() != ".mp4" or output.exists():
        raise ValueError("请为成片指定新的 .mp4 路径，不能覆盖原片或已有文件")
    for stream in ("a", "v"):
        if decoded_duration(args.ffmpeg, source, stream) < ms * 1000:
            raise ValueError(f"原片{'音频' if stream == 'a' else '画面'}不足 {ms / 1000:g} 秒")
    output.parent.mkdir(parents=True, exist_ok=True)
    # The rational rate fits an integer number of frames even for millisecond edit lengths.
    frames = max(1, round(ms * 24 / 1000))
    rate = Fraction(frames * 1000, ms)
    with tempfile.TemporaryDirectory(dir=output.parent, prefix=".finishing-") as tmp:
        stage = Path(tmp)
        filters = [f"fps={rate}:start_time=0", f"trim=end_frame={frames}"]
        if captions:
            (stage / "captions.srt").write_text(captions + "\n", encoding="utf-8")
            fonts = stage / "fonts"
            fonts.mkdir()
            shutil.copyfile(args.font_file, fonts / ("caption" + args.font_file.suffix))
            if not re.fullmatch(r"[\w \-]+", args.font_family):
                raise ValueError("无效字体名称")
            style = f"FontName={args.font_family},FontSize=13,Alignment=2,MarginV=25,Outline=1,Shadow=0"
            filters.append(f"subtitles=filename=captions.srt:fontsdir=fonts:force_style='{style}'")
        encoded = stage / "finished.mp4"
        subprocess.run([args.ffmpeg, "-v", "error", "-xerror", "-nostdin", "-protocol_whitelist", "file",
                        "-f", "mov", "-i", str(source),
                        "-map", "0:v:0", "-map", "0:a:0", "-vf", ",".join(filters),
                        "-t", f"{ms / 1000:.3f}", "-c:v", "libx264", "-pix_fmt", "yuv420p",
                        "-crf", "18", "-preset", "fast", "-c:a", "aac", "-ar", "48000", "-b:a", "192k",
                        "-movflags", "+faststart", str(encoded)], cwd=stage, check=True)
        # Progress timestamps are microseconds; 21us is one 48 kHz audio sample.
        for stream in ("v", "a"):
            if abs(decoded_duration(args.ffmpeg, encoded, stream) - ms * 1000) > 21:
                raise ValueError("导出时长异常，成片未发布")
        os.link(encoded, output)  # atomic, including when two finishers target the same name


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("input", "edit", "subtitles", "output"):
        parser.add_argument("--" + name, type=Path, required=True)
    parser.add_argument("--ffmpeg", default=shutil.which("ffmpeg") or "ffmpeg")
    parser.add_argument("--font-file", type=Path, default=Path(os.environ.get("WINDIR", "C:/Windows")) / "Fonts/msyh.ttc")
    parser.add_argument("--font-family", default="Microsoft YaHei")
    try:
        finish(parser.parse_args())
    except (OSError, ValueError, KeyError, subprocess.CalledProcessError) as error:
        print(error, file=sys.stderr)
        sys.exit(1)
