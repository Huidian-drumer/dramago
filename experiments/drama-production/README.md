# DramaGo 内部样片制作

在仓库根目录运行下面的命令。本机制作台可从既有正式稿开始，也可导入 TXT、DOCX 或粘贴正文。分镜、样片审核和作品版本保存在该浏览器中。

```sh
node scripts/build-browser-local.mjs
node scripts/preview-production-workbench.mjs
```

打开 http://127.0.0.1:8794/ 。确认分镜后可下载制作单或单镜样片任务。选了参考图时，将图片放在任务 JSON 的同一目录。

## 制作和审核内部样片

从已下载的整集制作单选取连续镜头，生成即梦请求。已下载单镜任务时可以直接做下一步。

```sh
node experiments/drama-production/jimeng-board.mjs 制作单.json 请求.json --shots H05,H06 --duration 12 --image 图1.png --image 图2.png
node experiments/drama-production/jimeng.mjs prepare 请求.json 回执目录
```

免费预检记录提示词、参数和参考图指纹。首次授权由操作者在即梦官方网页内完成。确认这一条的扣费后，使用同一请求、样片编号和回执目录运行。

```sh
node experiments/drama-production/jimeng.mjs submit 请求.json 回执目录 --confirm-one-paid-job
node experiments/drama-production/jimeng.mjs status 请求.json 回执目录
node experiments/drama-production/jimeng.mjs download 请求.json 回执目录
```

保存回执目录可在重开程序后查询同一条任务。若提交结果未知，请先从即梦查看已有任务记录。新建回执目录再次提交可能会重复计费。回执和登录信息都留在操作者本机。

## 带时间码的制作工程

《不放葱》示例包中的原始工程含每个镜头、动作和对白的编号及时间。将 `project.json` 解压出来，把参考图放入样片目录。

```sh
node experiments/drama-production/sample-plan.mjs project.json 样片目录 H05=图1.png H06=图2.png
```

输出包括 `edit.json`、`对白.srt` 和 `jimeng-request.json`。对原始素材验收声音和台词后，可从下载的 MP4 按工程时长剪裁并烧录字幕。

```sh
py experiments/drama-production/render-generated.py --input 即梦原片.mp4 --edit 样片目录/edit.json --subtitles 样片目录/对白.srt --output 样片终版.mp4 --ffmpeg ffmpeg.exe
```

`render-animatic.py --help` 提供 Windows 本机分镜预演的用法，可用静态图和已安装的普通话声音检查节奏。实际人物动作和口型用即梦生成的视频验收。
