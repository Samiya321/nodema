# 协议与格式

| 协议 | 检测支持的传输 |
| --- | --- |
| Shadowsocks | TCP；AEAD、2022 系列、`none`；obfs、v2ray-plugin |
| Trojan | TCP / WS / gRPC，TLS 或 REALITY |
| AnyTLS | TLS |
| Hysteria2 | QUIC；端口跳跃、salamander 混淆 |
| VMess | TCP / WS / gRPC，明文或 TLS |
| VLESS | TCP / WS / gRPC，明文、TLS 或 REALITY；Vision |

**导入格式**：分享链接、Base64 列表、Clash/Mihomo YAML、sing-box JSON，以及 Loon、Surge、Quantumult X 的节点行。Sub-Store 填完整的 `/api/subs` 网址，只取原始内容，不执行上游脚本。

**导出格式**：Clash/Mihomo、节点链接（小火箭、v2rayN）、Surge、sing-box，以及 JSON/CSV 报告。Surge 输出是每行一个节点的列表，在 Surge 里作为策略组的外部列表（`policy-path`）使用；VLESS 需要 Surge iOS 6.0 或 Mac 6.12 以上。Surge 不支持的组合会跳过，例如 Trojan 的 gRPC 和 REALITY。

## 规则

- 不认识或无法等价转换的参数会保留并参与去重，检测和导出时显示“暂不支持”，不会悄悄删掉参数后硬试。
- 各导出格式能表达的参数不同，某个节点无法写进某种格式时，只在那种格式里跳过。
- 扫码链接只供临时试用，会省略链接写不下的参数，并在弹窗里列出省略了什么。
- XHTTP、HTTP Upgrade 和 `pcs` 证书固定试过但真实节点几乎全失败，保持不支持。以后新增映射，上线后用 `diagnose.yml` 核对实际可用率。
- Hysteria2 用 UDP，不做入口 TCP 检查。

解析器依据公开格式独立实现，对照过 [Sub-Store](https://github.com/sub-store-org/Sub-Store)（AGPL-3.0）和 [subconverter](https://github.com/tindy2013/subconverter)（GPL-3.0），没有复制其源码。

## 本机验证

```bash
uv run python scripts/install_mihomo.py
uv run python scripts/smoke_protocols.py
```

脚本只在本机起临时服务端做真实握手，不连接公网节点。

## GeoIP

入口地区和 ASN 来自 GeoLite2。默认从 [P3TERX/GeoLite.mmdb](https://github.com/P3TERX/GeoLite.mmdb) 下载，配置 MaxMind 账号后优先用官方源。下载失败只会让入口资料显示未知，不影响检测。This product includes GeoLite2 Data created by MaxMind, available from https://www.maxmind.com。
