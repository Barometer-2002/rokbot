# Tokyo Caddy 站点压缩与缓存调优指南（`/etc/caddy/sites/prokbot-web.caddy`）

> 本文档对应网页版首屏优化任务 B，面向具备 `43.167.180.53` 登录权限的运维/发布人员（ikun）执行。
> **操作边界**：只备份并修改 `/etc/caddy/sites/prokbot-web.caddy`，**绝不覆盖整份 `/etc/caddy/Caddyfile`**，不触碰 `share.cosfoc.com`、其他站点文件或 `rokbot-live` 容器。

---

## 1. 上游 Host 已核对的现状（`host/server/web-client.mjs`）

在不动 Host 的前提下，上游 `127.0.0.1:18080` 的 `WebClient` 已经具备以下行为：

1. **预压缩 gzip**：`WebClient.replace()` 安装界面包时，对大于等于 `1024` 字节的 `html / js / mjs / css / json / map / svg / txt / wasm` 静态资源生成 level-9 `.gz` 旁路文件。
2. **按请求头返回 `.gz`**：`WebClient.serve()` 检查请求头 `Accept-Encoding` 是否包含 `\bgzip\b`；命中则直接流式返回 `.gz` 并附带 `Content-Encoding: gzip`、`Vary: Accept-Encoding, Cookie`；不带 `gzip` 时返回原始文件。
3. **缓存头**：
   - `/web/renderer/assets/*`：`Cache-Control: private, max-age=31536000, immutable` + `ETag`
   - `/web/renderer/index.html` 与未带哈希的 `/web/client/*`：`Cache-Control: private, no-cache` + `ETag`

**Caddy 侧定位**：
- 维持 Host 预压缩 `.gz` 的低 CPU 路径，在 Caddy 站点配置启用 `encode br gzip` 作为兜底（对未命中 Host `.gz` 的响应，如 API JSON、`Accept-Encoding: br` 请求或 `< 1KB` 资源启用 Brotli / gzip）；
- 对 `/web/renderer/assets/` 下所有资源以及 `/web/client/` 下带内容哈希的资源统一保证 `Cache-Control: private, max-age=31536000, immutable`；
- **绝不**对 `index.html`、未带哈希的 `/web/client/*`、`/web/login` 及任何 API/事件流（`/web/api/*`、`/local/*`、`/api/*`、`/events`）加长缓存；
- 必须保留 `private`（不可改为 `public`），因为 `/web/renderer/*` 与 `/web/client/*` 依赖 `rokbot_web` 登录 Cookie 鉴权。

---

## 2. 改前备份（必做）

```bash
sudo cp -a /etc/caddy/sites/prokbot-web.caddy \
  "/etc/caddy/sites/prokbot-web.caddy.bak.$(date +%Y%m%d-%H%M%S)"
ls -la /etc/caddy/sites/prokbot-web.caddy*
```

---

## 3. `/etc/caddy/sites/prokbot-web.caddy` 站点配置改法

> 下面给出的是站点块内的增量片段；执行时请保留原站点文件里的域名、TLS、日志或现有头配置，仅合并压缩与缓存规则，并确认上游仍指向 `127.0.0.1:18080`。

### 方案一（推荐默认）：Caddy `encode br gzip` 兜底 + 严格哈希资源 `private, immutable`

```caddyfile
# 1. 压缩：Host 已返回 Content-Encoding: gzip 时 Caddy 自动透传不重复压缩；
#    对其余未压缩响应（API JSON、小于 1KB 资源、仅传 Accept-Encoding: br 的客户端）启用 br/gzip 兜底。
encode {
    br 5
    gzip 6
}

# 2. 仅匹配带哈希/版本指纹的静态资源（不匹配 index.html、未带哈希的 /web/client/*.js 与 API）
@hashed_static {
    path_regexp hashed_static ^/web/(?:renderer/assets/.+|client/.+-[A-Za-z0-9_-]{8,}\.[a-z0-9]+)$
}
header @hashed_static {
    Cache-Control "private, max-age=31536000, immutable"
}

# 3. 显式确保入口页与未带哈希的桥接脚本、API 不走长缓存（保留 Host 的 private, no-cache + ETag）
@no_long_cache {
    path /web /web/ /web/login /web/renderer/index.html /web/manifest.webmanifest /web/api/* /local/* /api/* /events /notifications/*
}
header @no_long_cache {
    ?Cache-Control "private, no-cache"
}

reverse_proxy 127.0.0.1:18080 {
    # SSE /events 与 WebSocket 保持流式透传，不缓冲
    flush_interval -1
}
```

### 可选增强（仅当希望浏览器 `Accept-Encoding: gzip, br` 也优先拿到 Brotli 时）

说明：Caddy v2 默认看到上游响应已带 `Content-Encoding: gzip` 时**不会**解压再重压为 Brotli。以实测 `1.3.0` 分包后的 `index.eager-app-core-*.js` 为例，`gzip -9` 为 **1,331.6 KiB**，Brotli（默认质量）为 **1,001.3 KiB**（可再省约 330 KiB，即 ~24.8%）。若希望优先把 Brotli 发给浏览器并可接受 Caddy 对首次缓存资源做一次压缩（注意当前 Cloudflare 为灰云直连，未做 CDN 缓存），可对 `@hashed_static` 增加 `br` 协商分流：

```caddyfile
@hashed_static_br {
    path_regexp hashed_static_br ^/web/(?:renderer/assets/.+|client/.+-[A-Za-z0-9_-]{8,}\.[a-z0-9]+)$
    header Accept-Encoding *br*
}
handle @hashed_static_br {
    header Cache-Control "private, max-age=31536000, immutable"
    encode br 5
    reverse_proxy 127.0.0.1:18080 {
        # 让 Host 返回原始未压缩字节，由 Caddy 压成 br（未带 br 的客户端仍走下方直连 Host 预压缩 .gz）
        header_up Accept-Encoding "identity"
    }
}
```

> 若采用上述 `@hashed_static_br` 块，请把它放在默认 `reverse_proxy 127.0.0.1:18080` 之前（Caddy 按 `handle` 匹配优先级生效），并避免在 `encode` 上对非哈希动态接口覆盖 Host 的既有头。

---

## 4. 校验与生效命令

```bash
# 1. 语法与全配置树校验（只读校验，不触发线上变更）
sudo caddy validate --config /etc/caddy/Caddyfile

# 2. 确认无误后热重载 Caddy
sudo systemctl reload caddy
```

---

## 5. 是否会造成线上中断的判断

- **`caddy validate`**：完全只读检查，零影响。
- **`systemctl reload caddy`**：Caddy v2 采用热重载（在进程内拉起新配置、完成监听切换后再平滑排空旧 worker）：
  - **普通 HTTP 短请求**：无中断（0 丢包）；
  - **长连接（SSE `/events`、WebSocket、VNC）**：在旧配置排空宽限期后可能断开重连；RokBot 网页端桥接层具备自动重连能力，但若当时有人正在用网页端 VNC 或进行实时语音通话，建议避开活跃时段执行 `reload`；
  - **Host 进程 (`127.0.0.1:18080`)**：完全不重启，不影响桌面端/移动端在线状态。

---

## 6. 生效后验证命令

将 `<DOMAIN>` 替换为实际网页端域名，`<COOKIE>` 替换为已登录浏览器的 `rokbot_web=...`（或先在已登录设备浏览器 DevTools Network 面板核对响应头，切勿把真实 Cookie 粘贴到文档/日志中）：

```bash
# 1. 确认 index.html 不被强缓存
curl -sI -H "Cookie: rokbot_web=<COOKIE>" -H "Accept-Encoding: gzip, br" \
  "https://<DOMAIN>/web/renderer/index.html" | grep -iE 'HTTP/|cache-control|content-encoding|etag|vary'
# 预期：cache-control: private, no-cache；含 etag；无 immutable

# 2. 确认未带哈希的 /web/client/bridge.js 不被强缓存
curl -sI -H "Cookie: rokbot_web=<COOKIE>" -H "Accept-Encoding: gzip, br" \
  "https://<DOMAIN>/web/client/bridge.js" | grep -iE 'HTTP/|cache-control|content-encoding|etag'
# 预期：cache-control: private, no-cache

# 3. 确认 API 不被缓存
curl -sI -H "Accept-Encoding: gzip, br" \
  "https://<DOMAIN>/web/api/session" | grep -iE 'HTTP/|cache-control|content-encoding'
# 预期：无 max-age=31536000 / immutable

# 4. 确认 Host 按 Accept-Encoding 返回 gzip，且带哈希资源有 private, immutable 长缓存
curl -sI -H "Cookie: rokbot_web=<COOKIE>" -H "Accept-Encoding: gzip" \
  "https://<DOMAIN>/web/renderer/assets/<CORE_CHUNK>.js" | grep -iE 'HTTP/|cache-control|content-encoding|vary'
# 预期：cache-control: private, max-age=31536000, immutable；content-encoding: gzip

# 5. 确认 Caddy Brotli 兜底生效（仅传 Accept-Encoding: br 时 Host 不返回 .gz，由 Caddy 压缩为 br）
curl -sI -H "Cookie: rokbot_web=<COOKIE>" -H "Accept-Encoding: br" \
  "https://<DOMAIN>/web/renderer/assets/<CORE_CHUNK>.js" | grep -iE 'HTTP/|cache-control|content-encoding|vary'
# 预期：cache-control: private, max-age=31536000, immutable；content-encoding: br
```

---

## 7. 回滚命令

如发现异常，使用第 2 步生成的备份文件直接还原并热重载（将 `<TIMESTAMP>` 替换为实际备份时间戳）：

```bash
sudo cp -a /etc/caddy/sites/prokbot-web.caddy.bak.<TIMESTAMP> /etc/caddy/sites/prokbot-web.caddy \
  && sudo caddy validate --config /etc/caddy/Caddyfile \
  && sudo systemctl reload caddy
```
