# 部署环境笔记（多用户上线前必读）

整理自 2026-12-14 的排查对话（https://chatgpt.com/s/cx_6b1fbdaa93b08191933d4b0e0b9efcc3），
仅作背景记录与排障依据，不是本仓库的接口契约。

## 为什么必须用这个插件做多用户

DSH 上游没有账号模型：默认的 token 认证成功后，所有连接都是 `owner` 主体。
所以只在前面套 Nginx 登录不能让用户之间隔离会话——隔离要靠本插件
（`dsh-login`）自己打标 Peer、收窄列表与按 id 拒绝。

## 本机的现状（2026-12 记录）

| 项 | 桌面版 | Web 版 |
|---|---|---|
| DSH | 0.3.0-rc.1 | 0.3.0-rc.1 |
| Node | 24.22.3 | 22.22.2 |
| pnpm | 11.28.5（内置） | 9.3.0（系统安装） |
| 插件安装 | 成功 | 失败（`ERR_PNPM_ADDING_TO_ROOT`） |

DSH 把每个 profile 目录初始化为 pnpm workspace，旧版 pnpm 拒绝直接向 workspace
根目录加依赖。修复（只影响 Web profile）：

```sh
echo 'ignore-workspace-root-check=true' >> ~/.dsh/profiles/web/.npmrc
```

验证过：加这行后同一份插件可以安装；或用桌面版内置的 pnpm 11 安装也成功。

## profile 是彼此独立的

```
~/.dsh/
├── .credentials.yaml        共用凭据
└── profiles/{desktop,web,acp}/
    ├── cordis.patch.yml     各自的 API 供应商与模型
    └── node_modules/        各自安装的插件
```

- 每个 profile 的 `cordis.patch.yml` 独立，API 供应商/模型/插件都可能不同；
- 不要用一份配置整份覆盖另一个 profile（会丢掉各端独有设置）；
- 排查“为什么某个自定义 API 在这个端看不到”时，先确认它写进了哪个 profile。

## 目标部署形态

```
https://<域名>  →  登录页（本插件）  →  DSH  →  各用户独立会话/目录
                                            └→ 首管理员：全部会话 + 用户管理
```

- 每个普通用户自动获得 `<DSH_HOME>/workspaces/<用户名>` 默认工作区；
- 三种角色：首管理员（最早创建的管理员，看全部）/ 管理员（看自己 + 普通用户）/ 普通用户（只看自己）；
- 模型 API 只需在服务器上配置一次，浏览器与手机共用同一入口。

## iOS / 移动端

- 上游没有官方 iOS 版；官方 iOS App 只是普通聊天客户端。
- 第三方：DeepHarness（远程连接客户端，需要一台常开的 Mac/服务器跑 Web 服务）、
  Fish Pocket（内置 Harness 运行时）。
- 直接用手机 Safari 打开同一个 Web 地址即可，与本插件无关。
