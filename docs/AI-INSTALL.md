# 用本地 AI 安装 Mentory

按以下顺序在当前用户的电脑上安装。先识别操作系统及桌面环境，保留现有学习空间。遇到系统管理员授权时，由用户在系统提示中亲自确认。

## 1. 检查 Node.js、npm 和 Git

运行 `node --version`、`npm --version` 和 `git --version`。Node.js 低于 20 或缺失时需要安装。已经有 Node.js 20、22 或较早的 24 时也请升级，Mentory 当前的 DeepSeek Harness 依赖要求 Node.js 24.9 或更新版本。优先使用最新的 Node.js 24 LTS。

| 平台 | 缺失或需要升级时 |
| --- | --- |
| Windows | 用 PowerShell 运行 `winget install --exact --id Git.Git` 和 `winget install --exact --id OpenJS.NodeJS.LTS` 中需要的命令。已安装但版本过低时，用 `winget upgrade --exact --id OpenJS.NodeJS.LTS`。重新打开终端核对版本。 |
| macOS | 使用已有的 Homebrew，按需运行 `brew install git` 和 `brew install node@24`。运行 `export PATH="$(brew --prefix node@24)/bin:$PATH"` 后核对版本。缺少 Homebrew 时可让用户安装 Homebrew，或使用 Node.js 官方安装包和系统的 Git。 |
| Linux | Debian 或 Ubuntu 可用 `sudo apt update` 和 `sudo apt install git`。若发行版提供满足版本要求的 Node.js 和 npm，可用系统包管理器。否则使用已有的 nvm，或按 [nvm 官方说明](https://github.com/nvm-sh/nvm#installing-and-updating)安装，再运行 `nvm install 24` 和 `nvm use 24`。 |

## 2. 从 GitHub 安装并启动

```sh
npm install -g github:bnncrr/Mentory
mentory --version
mentory
```

确认 `mentory --version` 退出码为 0。若 npm 拒绝 Git 来源，仅对这一条安装命令加 `--allow-git=all`，并使用上面已核对的仓库地址。若全局安装目录不可写，优先使用当前用户的 npm 安装目录或 Node 版本管理器。启动后读取终端地址，并核对打开的是本机 Mentory 页面。需要隔离验收时，运行 `mentory --port 0 --data-dir <新建的临时目录> --no-open --no-update-check`。

## 3. 由用户在浏览器中初始化模型

打开「设置 → 模型连接」，请用户选 DeepSeek 或所用的兼容协议，填写服务根地址和模型 ID。请用户直接在浏览器里输入 API Key，点「保存并使用」。本机模型可按其服务配置使用兼容地址。用户可以自行发送一句话确认班主任有回复。

API Key 应只在本机设置中输入。避免在聊天中收集或回显 Key，以及将它放进命令行、源码、快捷方式、截图或公开日志。对于明确要求使用现有外部密钥文件的用户，可配置 `MENTORY_API_KEY_FILE` 指向其受保护的文件。

## 4. 创建桌面快捷方式

使用当前账户，先解析实际桌面目录和已验证可用的 Mentory 命令。生成的启动器保留默认打开浏览器的行为，并在终端前台运行。

- **Windows**。在 PowerShell 用 `[Environment]::GetFolderPath('DesktopDirectory')` 定位桌面，用 `(Get-Command mentory.cmd).Source` 找到 npm 启动脚本，用 `(Get-Command node.exe).Source` 找到 Node。创建 `Mentory.cmd`，第一行写 `@echo off`，第二行用 `set "PATH=<Node 所在目录>;%PATH%"`，第三行用 `call "<mentory.cmd 的绝对路径>"`，最后用 `if errorlevel 1 pause` 保留错误供用户查看。把占位符替换为实际值，正确引号和转义路径。
- **macOS**。在用户桌面创建 `Mentory.command` 并执行 `chmod u+x`。第一行写 `#!/bin/bash`，用 `export PATH="<Node 所在目录>:$PATH"` 加入实际 Node 目录，再用 `exec "<mentory 的绝对路径>"` 启动。Homebrew 和 nvm 安装都应从当前已验证的命令解析路径。双击由 Terminal 打开。
- **Linux**。用 `xdg-user-dir DESKTOP` 定位桌面，命令不可用时询问实际桌面目录，常见位置是 `$HOME/Desktop`。在用户目录写一个带执行权限的 shell 脚本，按 macOS 的方式设置实际 Node 目录并执行 Mentory。在桌面创建 `Mentory.desktop`，写入以下内容并按桌面提示启用启动权限。将 `Exec` 改成脚本的实际绝对路径，按 Desktop Entry 规则引用和转义。

```ini
[Desktop Entry]
Type=Application
Name=Mentory
Exec="<启动脚本的绝对路径>"
Terminal=true
Categories=Education;
```

关闭首次启动的终端应用后，再由用户双击快捷方式，确认终端显示实际地址、浏览器打开了学习空间。核对快捷方式的位置，并告知用户平时保持运行窗口开启，按 Ctrl+C 正常退出。安装在更新 Node 版本后若换了路径，重新生成快捷方式。

## 5. 更新

退出当前运行的 Mentory 后重新运行 `npm install -g github:bnncrr/Mentory`，再用桌面快捷方式打开。默认后台检查只提醒新版。使用 `mentory --no-update-check` 或环境变量 `MENTORY_NO_UPDATE_CHECK=1` 可关闭检查。
