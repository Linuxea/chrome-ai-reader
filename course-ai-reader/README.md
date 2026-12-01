# 小🍐子拆解课 · 交互式代码课程

把 `chrome-ai-reader` 这个 Chrome 扩展拆成 7 个模块讲给**不懂编程、但要指挥 AI 改代码**的人听。

打开 `index.html` 就能看（唯一外部依赖是 Google Fonts CDN，离线也能用）。

## 内容

| 模块 | 主题 | 比喻 |
|---|---|---|
| 01 | 小🍐子是什么 + 一次提问的旅程 | 一次快递的旅程 |
| 02 | 认识演员：四个角色与它们的边界 | 编辑部 |
| 03 | 他们怎么对话（端口 / 明信片 / 契约） | 专线电话 vs 寄明信片 |
| 04 | 外部世界：模型、搜索、语音与本地代工厂 | 一条供应链（发电厂 / 印刷厂 / 快递） |
| 05 | 聪明的地方：三道保险、角标魔术、接力赛 | 接力赛 |
| 06 | 坏掉的时候：急诊室分诊图 | 急诊室分诊台 |
| 07 | 全局图与施工须知 | 地图与交通规则 |

## 目录结构

```
index.html        ← 成品（build.sh 拼出来的，别手改）
styles.css        ← 参考文件，逐字复制，不要重新生成
main.js           ← 参考文件，逐字复制，不要重新生成
_base.html        ← 页面外壳（标题、配色、导航点）
_footer.html      ← 参考文件
build.sh          ← cat _base.html modules/*.html _footer.html > index.html
modules/          ← 7 个模块，每个只含一个 <section class="module">
briefs/           ← 写每个模块前的详细提纲（改内容时先改这里）
verify.py         ← 结构校验：标签配平、data-steps JSON、onclick 白名单、元素计数
smoke.cjs         ← 真浏览器冒烟测试：驱动群聊/流程/测验/找 bug/架构图/提示词/导航
shoot.cjs         ← 用 DevTools 协议给各模块截图
```

## 改内容

1. 改 `briefs/0N-*.md`（提纲 + 逐字代码片段）
2. 改 `modules/0N-*.html`
3. `bash build.sh`
4. `python3 verify.py` —— 必须输出 `none ✓`
5. `node smoke.cjs index.html` —— 必须 12/12 通过

**铁律**：`styles.css` 和 `main.js` 永远从 skill 的 `references/` 复制，不要重新生成。
模块文件里只能出现 `<section>`，不能有 `<html>` / `<head>` / `<body>` / `<style>` / `<script>`。

## 冒烟测试需要浏览器

本机没有系统 Chrome，用 Playwright 缓存里的 Chrome for Testing：

```bash
# 缺 libnspr4 / libnss3 时（无 root 也能用）：
mkdir -p /tmp/chromedeps && cd /tmp/chromedeps
apt-get -o Acquire::http::Proxy="$HTTPS_PROXY" download libnspr4 libnss3
for d in *.deb; do dpkg-deb -x "$d" root/; done
export LD_LIBRARY_PATH=/tmp/chromedeps/root/usr/lib/x86_64-linux-gnu
```

## 课程里引用的都是真实代码

所有代码块都从 `src/` 里**逐字**复制，标注了文件路径。课程里指出的一处真实缺陷
（TTS 流式切段与批量切段不一致，见模块 06「陷阱六」）是本课实测复现的：

```bash
# 复现：同一段带代码块的文本，分别走两条切段路径
# 批量路径（播放按钮 / 下载）保留结论；流式路径（自动朗读）把结论吞掉
```
