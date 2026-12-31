# TT Center Android → Mac 私有网关

范围：仅 Android ARM64、指定应用的 IPv4 网页 TCP 80/443。不是全协议 VPN。使用本人授权的设备及网络，遵守网络和 UU 的适用条款。不会改系统代理、打开路由器端口、安装根证书或把手机流量交给 ChatCode 消息中继。网关是独立的 Python 进程，不随 ChatCode 自动启动。

## 同网使用

1. 国内 Mac 和手机在同一可信的 Wi-Fi 或可路由的私网，关闭 AP 客户端隔离。确认 UU 已将国内 Mac 的 `127.0.0.1:1080` 映射到海外的**需认证且拒绝内网目标**的 SOCKS5。准备 Python ≥3.11 和 OpenSSL。建议固定 Mac 的 DHCP 地址。不要把网关映射至公网。
2. 在 ChatCode 仓库根目录的本机终端执行：

```sh
MAC_IP=$(ipconfig getifaddr en0)  # 非 Wi-Fi 接口请替换为实际 LAN IPv4
python3 scripts/tt-vpn/gateway.py pair "$MAC_IP"
python3 scripts/tt-vpn/gateway.py serve "$MAC_IP"
```

`pair` 仅首次或添加设备时执行，显示设备 ID 和密钥性质的配对码（地址、端口、证书 SHA-256、随机令牌）。每台设备单独生成，线下安全传递，不发到聊天或日志。`serve` 隐藏输入上游 1080 密码（不是 Mac 登录密码），也可由可信密码管理器经标准输入管道提供。密码仅存于进程内，不放入 argv、手机或配对码。防火墙若询问，仅在可信网络允许 TCP 18443。Ctrl+C 退出。

3. TT Center → 设置 → 网络加速 · VPN。粘贴配对码，填已安装的应用包名，默认 `com.android.chrome`。确认连接并在 Android 系统授权。先关闭浏览器自带安全 DNS、系统严格私人 DNS 和其他 VPN，重新启动浏览器清理旧的 DNS 缓存。访问 `https://api.ipify.org` 并与海外 IP 比对；访问直连域名看直连计数。断开可用应用按钮或常驻通知。结束/撤销 VPN 后恢复普通网络，不是断网保护模式。
4. 设备丢失或停用时，另开终端运行 `python3 scripts/tt-vpn/gateway.py revoke 设备ID`。正在运行的网关每秒检查撤销。手机端清除配置不等于网关端撤销。`~/.tt-vpn` 持有网关私钥、证书和令牌哈希，应仅本机用户可读。证书有效期 365 天；到期或私钥泄漏应先停服务，移走整个目录并重新配对所有设备。

## 路由和限制

- TT Center 不加入 VPN，避免网关和直连套接字回环。未选应用不受影响。指定应用通过 Android VpnService → hev-socks5-tunnel → 带临时凭据的回环 SOCKS5。引擎通过 198.18.0.2 解析虚拟 A 记录并还原域名。规则只匹配完整域名或带点边界的子域名，不是 IP 归属地识别。`.cn`（配置填 `cn`）和常用国内站点直连，支持编辑。自带 DoH 或缓存的真实 IP 可能无法匹配，默认交给网关。直连服务使用手机网络解析。
- 每条海外连接独立 TLS，客户端校验证书有效期及预配的叶证书指纹后才发送设备令牌。服务端核验令牌、端口、主机格式，拒绝私网 IP 字面量；域名由海外代理解析并做最终的非公网地址拦截。VPN 启动前测试上游密码。网关故障不将海外连接改为直连。仅手机和国内 Mac 之间使用此 TLS 层，UU 后段独立，HTTP 内容仍是明文，建议使用 HTTPS。
- 不提供 UDP、QUIC、IPv6、其他端口、跨公网自动穿透或后台保活重连。不要把依赖这些能力的即时通讯、游戏或支付应用加入列表。

## 开发验证

`python3 -B scripts/tt-vpn/check.py`（JDK 17，`tt-center` 与本仓库同级）：在回环地址使用临时密钥和模拟 SOCKS5，测试同一份 Android Java 转发代码。`--live` 从 stdin 读上游密码，走真实 1080，访问 api.ipify.org。测试不改正式配对和网络配置。

Android 源码在 `tt-center/mobile/modules/tt-vpn`，Expo 自动链接。首次构建需 Android NDK 27.1.12297006、curl、tar/xz、shasum；按 SHA-256 校验固定版本的 hev 源码后本地编译。移动端 `npx tsc --noEmit`，然后在 `mobile/android` 运行 `NODE_ENV=production ./gradlew :app:assembleRelease -PreactNativeArchitectures=arm64-v8a`。无需发布到服务器。
