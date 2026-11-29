# Rocky Linux 自动部署

采用 MomentSS 的服务器主动更新方式。GitHub Actions 在 `main` 的测试通过后发布 Release，校内机器的 systemd 定时器下载并验证部署包。应用监听 `127.0.0.1:6919`，由已有 Cloudflare Tunnel 转发。代码切换后会重启应用，并核对实际运行的版本。新版启动失败时恢复上一版。

## 目录与端口

| 用途 | 位置 |
| --- | --- |
| 应用根目录 | `/home/rocky/data/service/MarkCAD_workshop` |
| 运行版本 | `current` 指向 `releases/<发布标签>` |
| SQLite 与附件 | `state/cases.sqlite` |
| 站点口令与公网站点地址 | `app.env` |
| 更新配置 | `update.json` |
| Cloudflare Tunnel 源站 | `http://127.0.0.1:6919` |

## 1. 发布代码

把网站代码推送到 `fine-structure-constant/MarkCAD_workshop` 的 `main`。也可从 Actions 手动运行 **Publish MarkCAD deployment**。工作流用自带的 `GITHUB_TOKEN` 发布 `deployment.json` 和 `markcad-review.tar.gz`，服务器读取 Latest Release。工程档案、数据库和口令在 GitHub 以外单独保存。若另有手工 Release，保留部署 Release 的 Latest 标记。[GitHub Release 下载地址](https://docs.github.com/en/repositories/releasing-projects-on-github/linking-to-releases)

## 2. 首次安装到校内机器

服务器需要 Node.js 24、Python 3.9 或更新版本。以 `rocky` 登录，确保 `node --version` 和 `python3 --version` 可用。以下命令从已检出的仓库安装固定的更新脚本和 systemd 用户单元。私有仓库的首次检出可使用已有的 Git 凭据，也可从可信的本机检出传入 `deploy/`。

```bash
root="$HOME/data/service/MarkCAD_workshop"
install -d -m 700 "$root" "$root/tools" "$root/releases" "$root/state" "$HOME/.config/systemd/user"
cd "$root"
# 若 source 已检出，用 git -C source pull --ff-only 更新。
git clone https://github.com/fine-structure-constant/MarkCAD_workshop.git source

install -m 600 source/deploy/update.py source/deploy/release_bundle.py tools/
install -m 644 source/deploy/markcad-review.service source/deploy/markcad-update.service \
  source/deploy/markcad-update.timer "$HOME/.config/systemd/user/"
[ -e app.env ] || install -m 600 source/deploy/app.env.example app.env
[ -e update.json ] || install -m 600 source/deploy/update.example.json update.json
```

编辑 `app.env`，填写现有 Tunnel 公网域名对应的 HTTPS origin 和两个不同的口令，每个至少 12 个字符。origin 形如 `https://你的主机名`，末尾省略斜杠。若 systemd 日志提示找不到 Node，在同一文件的 `PATH` 中加上 Node 24 的 bin 目录。校内实例的独立运行时安装在 `runtime/`，口令由服务器的 `app.env` 统一保存。

公开仓库可直接使用默认更新配置。若仓库是私有的，在服务器上保存一个仅对本仓库具备 `Contents: Read` 的 fine-grained token，文件权限设为 `600`，将 `update.json` 的 `github_token_file` 设为其路径，例如 `github.token`。校内 Rocky 访问 GitHub 使用 MomentSS 已有的本机代理 `http://127.0.0.1:7890`，示例已设置 `proxy_url`。已经安装的实例需要在服务器的 `update.json` 中同步此值。可直连 GitHub 的机器可将此值设为空字符串。本机健康检查走直连。[GitHub Release 资产读取权限](https://docs.github.com/en/rest/releases/assets#get-a-release-asset)

```bash
sudo loginctl enable-linger rocky
systemctl --user daemon-reload
systemctl --user enable markcad-review.service
systemctl --user start markcad-update.service
journalctl --user -u markcad-update.service -n 40 --no-pager
curl -q --noproxy '*' -fsS http://127.0.0.1:6919/healthz
systemctl --user enable --now markcad-update.timer
```

健康检查预期返回 `status: ok`、Release 标签和 Git 提交。若首个 Release 尚未发布，先在 GitHub 查看工作流结果。

## 3. Cloudflare 与数据

现有 Tunnel 的应用路由应使用 HTTP 服务地址 `127.0.0.1:6919`，公网保持 HTTPS。服务器直接由 cloudflared 转发到应用。本机健康检查通过后，使用隧道域名打开登录页，再用上传口令录入案例。若要搬运现有 SQLite 数据，可停掉服务器应用后复制一致性备份到 `state/cases.sqlite`，再以 `rocky` 启动服务。把旧本机库部署到服务器前先确认服务器库中是否已有新记录。[Cloudflare Tunnel 主机名路由](https://developers.cloudflare.com/tunnel/concepts/routing/)

## 更新与回滚

```bash
root="$HOME/data/service/MarkCAD_workshop"
systemctl --user list-timers markcad-update.timer
journalctl --user -u markcad-update.service -u markcad-review.service -n 80 --no-pager
readlink "$root/current"
```

如果本机健康检查通过而公网访问失败，核对现有 Tunnel 的服务地址和 `app.env` 中的公网 origin。新版本启动失败且已恢复旧版时，定时器会跳过同一个失败标签。修复配置后可用 `python3 -B "$root/tools/update.py" --retry` 立即重试。

手工回滚先停掉 timer，确认更新服务已结束，再执行 `python3 -B "$root/tools/update.py" --rollback <本地发布标签>`。准备重新跟随 GitHub Latest 时，启动 timer。更新器和 systemd 单元通过首次安装所用的 `install` 命令升级，改动单元后运行 `systemctl --user daemon-reload`。
