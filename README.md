# resd-plugin-wechat

[中文](README.md) | [English](README-EN.md)

[res-downloader](https://github.com/putyy/res-downloader) 的微信视频号资源插件，用于捕获视频、图文图片及当前直播流，并处理需要解密的视频文件。

## 功能

- 支持播放抓取、详情抓取和完整抓取三种模式，默认使用播放抓取。
- 播放抓取在主播放器或卡片预览实际播放后捕获视频；当前图文开始播放时捕获该作品全部图片，每张图片独立保存。
- 抓取当前直播的 FLV 地址、直播间标题、主播和封面。未激活的预加载流不会生成资源。
- 支持按可用清晰度选择下载画质。
- 使用插件自带的 WASM 处理加密视频。
- 支持预览、下载、打开、复制和解密本地视频。

## 安装

发布后可在 `res-downloader` 的“插件管理”页面安装。也可以下载对应版本的源码 ZIP，通过“从压缩包安装”导入。

## 设置

- `抓取模式`：播放抓取仅在视频或图文开始播放时抓取；详情抓取在取得作品详情后抓取，无需播放；完整抓取合并页面媒体对象、详情和播放三种来源，可能包含推荐或预加载的作品，不会自动翻页。直播抓取不受此设置影响。切换后请重新打开视频号。
- 完整抓取模式也会登记观察到的视频号 MP4 地址。只取得 CDN 响应时，条目提供打开和复制地址操作，网页补报作品信息后可提供完整的资源操作。
- `下载画质`：普通视频支持默认、高清、中等和低清。高清优先按接口规格的分辨率、再按码率选择（包含可用 HDR 规格）；缺少排序信息时保留接口顺序。展示大小仍沿用接口值，可能与下载大小不同。图片和直播保持当前地址。
- `启用日志`：默认关闭，开启后记录播放器注入结果及数据校验失败原因。

### 支持的魔法变量

| 变量 | 说明 |
| --- | --- |
| `{{title}}` | 作品或直播间标题 |
| `{{created_at}}` | 作品创建日期，按本地时区格式化，默认 `20060102`；支持 `{{created_at:2006-01-02}}` 等格式，未提供有效时间时为空 |
| `{{ext}}` | 下载文件扩展名，不含开头的点 |
| `{{id}}` | 应用中的资源 ID |
| `{{kind}}` | 资源类型：`media.video`、`media.image` 或 `stream.live` |
| `{{plugin}}` | 插件 ID：`official.wechat` |
| `{{host}}` | 下载地址的主域名 |
| `{{track}}` | 下载轨道 ID：`video-primary`、`image-primary` 或 `live-primary` |
| `{{date}}` | 生成保存路径时的本地日期，默认 `20060102` |
| `{{time}}` | 生成保存路径时的本地时间，默认 `150405` |

## 注意事项

- 网页抓取期间请保持代理开启。播放器脚本加载时会检查一次 res-downloader 是否可用。检查失败时，当前页面会跳过抓取，播放不受影响。更新插件后请重新打开视频号，若仍使用旧脚本，请清理微信浏览器缓存。
- 播放抓取也会捕获首页自动播放和鼠标悬停后真正播放的预览视频；图文不依赖背景音乐播放，无配乐图文也可抓取。
- 直播录制需要在应用设置中配置 FFmpeg；结束时使用“停止并保存”。直播链接过期后需重新播放并抓取。
- 收到当前直播间信息和播放地址后，插件会显示直播资源。同一场直播的首页预览和详情页会合并为一条资源。

## 开发与校验

在 `res-downloader` 项目根目录执行：

```bash
go run main.go plugin lint ./plugins/resd-plugin-wechat
for fixture in ./plugins/resd-plugin-wechat/fixtures/*.json; do
  go run main.go plugin replay ./plugins/resd-plugin-wechat "$fixture"
done
node --test ./plugins/resd-plugin-wechat/tests/creation-time.test.js
node --test ./plugins/resd-plugin-wechat/tests/injection-cache.test.js
node --test ./plugins/resd-plugin-wechat/tests/playback.test.js
node --test ./plugins/resd-plugin-wechat/tests/live.test.js
node --test ./plugins/resd-plugin-wechat/tests/request.test.js
go run main.go plugin pack ./plugins/resd-plugin-wechat
```

脱敏 fixture 和测试覆盖视频捕获、直播关联、页面注入、资源去重及无效数据处理。

开发说明：`fixtures/` 用于请求、响应钩子的 CLI 回放；`tests/fixtures/` 用于资源报告契约测试，由 `tests/request.test.js` 和 `tests/live.test.js` 覆盖。

## License

[MIT](LICENSE)
