;window.__ModuleLoader__.load({ id: "dsh-plugin-login", factory: function (require) { return (/**
 * dsh-login settings-panel client half — plain browser JavaScript.
 *
 * This file is NOT transformed: scripts/build-client.mjs wraps it verbatim
 * into dist/client.js as the plugin's dsh.client registration (a module-loader
 * factory closure). Under option A (DSH ≥ 0.1.5-alpha.1) the plugin does NOT
 * provide the `connection` service — the shipped `connection` row owns /api —
 * so this half is a standalone settings-section contribution over the native
 * `slots` + `locale`: it registers 用户管理 for admins (user table +
 * create/reset/disable/remove + logout) or 账户 for ordinary users (identity +
 * logout).
 *
 * All styling runs through the framework's `--dsw-alias-*` theme tokens, so
 * the panel follows the app skin (light/dark) automatically. React and the
 * UI primitives come from the platform module-table seeds every bundle may
 * require; no cross-plugin value imports and no hard inject that could
 * deadlock (this fiber depends only on `slots`/`locale`, resolved by
 * ctx.inject when they exist).
 */
function (require) {
  var React = require('react')
  var useState = React.useState
  var useRef = React.useRef
  var useEffect = React.useEffect
  var useCallback = React.useCallback
  var h = React.createElement
  var primitives = require('@deepseek-ai/dsh-client-ui-primitives')
  var Button = primitives.Button
  var Input = primitives.Input
  var Modal = primitives.Modal
  var RiskConfirmation = primitives.RiskConfirmation
  // Directory-flow holes declared by dsh-client-ui-workspace.
  var FLOW_HOLES = ['sidebar.workspaces.directoryFlow', 'conversation.hero.workspace.directoryFlow', 'workspace.picker.directoryFlow']

  // ---- styles (settings-panel design language: 14/22 body, 12/18 caption,
  // 12px-radius outlined cards, --dsw-alias-border-l2 hairlines) ----
  var CSS = `
.dshlu-flow { display: flex; flex-direction: column; gap: 10px; }
.dshlu-flowactions { display: flex; justify-content: flex-end; gap: 8px; }
.dshlu-rowchip { margin-left: 6px; max-width: 96px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; color: var(--dsw-alias-label-tertiary); }
.dshlu-filterbtn { display: inline-flex; align-items: center; }
.dshlu-popover { min-width: 180px; padding: 8px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 12px; background: var(--dsw-specific-input-major); box-shadow: var(--dsw-shadow-lv2); display: flex; flex-direction: column; gap: 4px; }
.dshlu-pophead { font-size: 12px; color: var(--dsw-alias-label-caption); padding: 2px 6px; }
.dshlu-poplist { max-height: 320px; overflow-y: auto; display: flex; flex-direction: column; gap: 2px; }
.dshlu-popitem { text-align: left; padding: 6px 8px; border-radius: 8px; border: none; background: none; color: var(--dsw-alias-label-primary); font-size: 14px; cursor: pointer; }
.dshlu-popitem:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dshlu-popitem--active { font-weight: 600; }
.dshlu-section { display: flex; flex-direction: column; gap: 12px; max-width: 720px; color: var(--dsw-alias-label-primary); }
.dshlu-title { margin: 0; font-size: 16px; line-height: 24px; font-weight: 500; color: var(--dsw-alias-label-primary); }
.dshlu-intro { margin: 0; font-size: 14px; line-height: 22px; color: var(--dsw-alias-label-tertiary); }
.dshlu-notice { margin: 0; font-size: 12px; line-height: 18px; min-height: 18px; }
.dshlu-notice--error { color: var(--dsw-alias-state-error-primary); }
.dshlu-notice--success { color: var(--dsw-alias-state-success-primary); }
/* ONE shared grid for the whole table: .dshlu-table owns the columns and
   the header/rows are subgrids spanning all of them, so every track —
   including the content-sized 状态/操作 ones — resolves once for the whole
   table. (Per-row grids were the bug: max-content tracks sized to each
   container's own content, so the narrow header labels got ~30px tracks
   while the rows' buttons got ~250px — header and body fully misaligned.)
   Head and row share identical side insets (14px padding + 1px border)
   so the subgrid tracks also start at the same origin pixel. */
.dshlu-table { display: grid; grid-template-columns: minmax(0, 1.2fr) minmax(0, 1fr) max-content max-content; column-gap: 8px; row-gap: 8px; align-items: center; margin: 4px 0 0; }
.dshlu-head, .dshlu-row { display: grid; grid-template-columns: subgrid; grid-column: 1 / -1; align-items: center; }
.dshlu-head { padding: 0 14px; border: 1px solid transparent; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-caption); }
.dshlu-head > :last-child { text-align: right; }
.dshlu-row { padding: 8px 14px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 12px; }
.dshlu-row:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dshlu-row--disabled .dshlu-name { color: var(--dsw-alias-label-tertiary); }
.dshlu-name { display: inline-flex; align-items: center; flex-wrap: wrap; gap: 6px; min-width: 0; font-size: 14px; line-height: 22px; font-weight: 500; overflow-wrap: anywhere; }
.dshlu-cell { font-size: 14px; line-height: 22px; color: var(--dsw-alias-label-secondary); }
.dshlu-cell--login { min-width: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-caption); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.dshlu-cell--status { display: flex; align-items: center; flex-wrap: nowrap; gap: 4px; }
.dshlu-cell--actions { display: flex; flex-wrap: nowrap; gap: 6px; justify-content: flex-end; white-space: nowrap; }
/* Narrow viewports drop the last-login column (header cell + row cells)
   instead of squeezing; subgridded rows follow the parent template. */
@media (max-width: 620px) {
  .dshlu-table { grid-template-columns: minmax(0, 1fr) max-content max-content; }
  .dshlu-head > :nth-child(2), .dshlu-row > .dshlu-cell--login { display: none; }
}
.dshlu-badge { flex: none; padding: 1px 6px; border: 1px solid var(--dsw-alias-border-l3); border-radius: 4px; font-size: 11px; line-height: 16px; color: var(--dsw-alias-label-secondary); }
.dshlu-badge--muted { color: var(--dsw-alias-label-caption); }
.dshlu-badge--admin { border-color: transparent; background: var(--dsw-alias-fill-tsp-secondary); color: var(--dsw-alias-label-secondary); }
.dshlu-badge--online { border-color: transparent; color: var(--dsw-alias-state-success-primary); }
.dshlu-badge--disabled { border-color: transparent; color: var(--dsw-alias-state-warn-label); }
.dshlu-danger { color: var(--dsw-alias-state-error-primary); }
.dshlu-card { border: 1px solid var(--dsw-alias-border-l2); border-radius: 12px; padding: 12px 14px; display: flex; flex-direction: column; gap: 10px; }
.dshlu-card h3 { margin: 0; font-size: 14px; line-height: 22px; font-weight: 500; }
.dshlu-fields { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.dshlu-fields > :first-child { flex: 1 1 140px; }
.dshlu-fields > :nth-child(2) { flex: 1 1 140px; }
.dshlu-check { display: inline-flex; align-items: center; gap: 6px; font-size: 14px; line-height: 22px; color: var(--dsw-alias-label-secondary); white-space: nowrap; }
.dshlu-account { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding-top: 12px; border-top: 1px solid var(--dsw-alias-border-l2); }
.dshlu-account-id { display: inline-flex; align-items: baseline; gap: 8px; min-width: 0; }
.dshlu-account-name { font-size: 14px; line-height: 22px; font-weight: 500; overflow-wrap: anywhere; }
.dshlu-account-role { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-caption); }
.dshlu-empty { padding: 8px 14px; font-size: 14px; line-height: 22px; color: var(--dsw-alias-label-tertiary); }
.dshlu-loading { padding: 8px 14px; font-size: 14px; line-height: 22px; color: var(--dsw-alias-label-tertiary); }
/* 按用户查看会话: bordered account rows that expand into their session list.
   Rows are <button>s so the whole line is a keyboard-reachable target; the
   default chrome is stripped and every colour comes from theme tokens. */
.dshlu-userlist { display: flex; flex-direction: column; gap: 8px; margin-top: 2px; }
.dshlu-user { display: flex; flex-direction: column; border: 1px solid var(--dsw-alias-border-l2); border-radius: 12px; overflow: hidden; }
.dshlu-userrow { display: flex; align-items: center; gap: 8px; box-sizing: border-box; width: 100%; padding: 8px 12px; border: 0; background: transparent; color: inherit; font-family: inherit; font-size: 14px; line-height: 22px; text-align: left; cursor: pointer; }
.dshlu-userrow:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dshlu-userrow:focus-visible { outline: 2px solid var(--dsw-alias-border-interactive); outline-offset: -2px; }
.dshlu-usermeta { margin-left: auto; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-caption); white-space: nowrap; }
.dshlu-userchevron { flex: none; width: 16px; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-caption); text-align: center; }
.dshlu-sessions { display: flex; flex-direction: column; border-top: 1px solid var(--dsw-alias-border-l2); }
.dshlu-sessionrow { display: flex; flex-direction: column; gap: 2px; box-sizing: border-box; width: 100%; padding: 8px 12px 8px 20px; border: 0; border-top: 1px solid var(--dsw-alias-border-l2); background: transparent; color: inherit; font-family: inherit; font-size: 14px; line-height: 22px; text-align: left; cursor: pointer; }
.dshlu-sessions .dshlu-sessionrow:first-child { border-top: 0; }
.dshlu-sessionrow:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dshlu-sessionrow:focus-visible { outline: 2px solid var(--dsw-alias-border-interactive); outline-offset: -2px; }
.dshlu-sessionhead { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; min-width: 0; font-weight: 500; }
.dshlu-sessiontitle { min-width: 0; overflow-wrap: anywhere; }
.dshlu-sessionmeta { display: flex; align-items: center; flex-wrap: wrap; gap: 2px 10px; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-caption); }
.dshlu-sessioncwd { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.dshlu-dialog-fields { display: flex; flex-direction: column; gap: 10px; }
.dshlu-dialog-desc { margin: 0; font-size: 14px; line-height: 22px; color: var(--dsw-alias-label-secondary); }
.dshlu-hostlist { display: flex; flex-direction: column; gap: 8px; }
.dshlu-hostrow { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 6px 10px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 10px; }
.dshlu-hostrow code { font-size: 13px; line-height: 18px; color: var(--dsw-alias-label-primary); overflow-wrap: anywhere; }
.dshlu-switchrow { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
.dshlu-switchtext { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.dshlu-switchlabel { font-size: 14px; line-height: 22px; font-weight: 500; color: var(--dsw-alias-label-primary); }
.dshlu-switchdesc { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); }
.dshlu-switch { position: relative; display: inline-flex; flex: none; width: 40px; height: 24px; margin-top: 0; cursor: pointer; }
.dshlu-switch input { position: absolute; opacity: 0; width: 0; height: 0; }
.dshlu-switch-track { position: absolute; inset: 0; border-radius: 12px; background: var(--dsw-alias-fill-tsp-secondary); border: 1px solid var(--dsw-alias-border-l3); transition: background 120ms ease; }
.dshlu-switch-knob { position: absolute; top: 3px; left: 3px; width: 18px; height: 18px; border-radius: 50%; background: var(--dsw-alias-label-secondary); transition: transform 120ms ease, background 120ms ease; }
.dshlu-switch input:checked + .dshlu-switch-track { background: var(--dsw-alias-state-success-primary); border-color: transparent; }
.dshlu-switch input:checked + .dshlu-switch-track + .dshlu-switch-knob,
.dshlu-switch input:checked ~ .dshlu-switch-knob { transform: translateX(16px); }
.dshlu-switch input:focus-visible + .dshlu-switch-track { outline: 2px solid var(--dsw-alias-border-interactive); outline-offset: 1px; }
.dshlu-switch input:disabled + .dshlu-switch-track { opacity: 0.5; }
.dshlu-switch-status { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-caption); }

/* ---- main-panel page (用户管理 opened as a full panel from the sidebar) ----
   The settings section above stays a compact 720px stack (it lives in the
   settings column). The main panel is a whole page, so it gets its own
   centred column with viewport-scaled page insets, section blocks, stat tiles
   and a card grid — otherwise a 720px list pinned to the left edge of a wide
   main area is exactly the "ugly" state this replaces. */
.dshlu-page { display: flex; flex-direction: column; align-items: center; box-sizing: border-box; width: 100%; max-height: 100%; overflow-y: auto; min-height: 100%; padding: 0 clamp(16px, 3vw, 36px); color: var(--dsw-alias-label-primary); }
.dshlu-pagecol { display: flex; flex-direction: column; gap: 20px; box-sizing: border-box; width: 100%; max-width: 1040px; padding: 30px 0 44px; }
.dshlu-hero { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.dshlu-heroTitle { margin: 0; font-size: 22px; line-height: 30px; font-weight: 600; letter-spacing: -0.01em; }
.dshlu-heroLede { margin: 0; max-width: 680px; font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-tertiary); }
.dshlu-stats { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; }
.dshlu-stat { display: flex; flex-direction: column; gap: 2px; padding: 14px 16px 12px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 14px; background: var(--dsw-alias-card-fill); }
.dshlu-statValue { font-size: 22px; line-height: 30px; font-weight: 600; font-variant-numeric: tabular-nums; color: var(--dsw-alias-label-primary); }
.dshlu-statLabel { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-caption); }
.dshlu-stat--success .dshlu-statValue { color: var(--dsw-alias-state-success-primary); }
.dshlu-stat--warn .dshlu-statValue { color: var(--dsw-alias-state-warn-primary); }
.dshlu-stat--muted .dshlu-statValue { color: var(--dsw-alias-label-caption); }
.dshlu-block { display: flex; flex-direction: column; gap: 8px; padding: 16px 18px 18px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 16px; background: var(--dsw-alias-card-fill); }
.dshlu-blockHead { display: flex; align-items: baseline; justify-content: space-between; gap: 10px; }
.dshlu-blockTitle { margin: 0; font-size: 14px; line-height: 22px; font-weight: 600; }
.dshlu-blockNote { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-caption); }
/* Setting ROWS live inside one block in the main panel (a card per switch
   left three short boxes separated by holes); hairlines separate the rows. */
.dshlu-block--rows { gap: 0; }
.dshlu-block--rows .dshlu-blockHead { padding-bottom: 10px; }
.dshlu-settingrow { padding-top: 14px; border-top: 1px solid var(--dsw-alias-border-l2); }
.dshlu-blockHead + .dshlu-settingrow { padding-top: 0; border-top: 0; }
.dshlu-avatar { flex: none; display: inline-flex; align-items: center; justify-content: center; width: 24px; height: 24px; border: 1px solid var(--dsw-alias-border-l3); border-radius: 50%; background: var(--dsw-alias-interactive-bg-hover); font-size: 11px; line-height: 1; font-weight: 600; color: var(--dsw-alias-label-secondary); text-transform: uppercase; }
@media (max-width: 720px) {
  .dshlu-stats { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .dshlu-pagecol { padding: 20px 0 32px; }
}
/* Main-page rhythm: rows get more breathing room and empty/loading states
   centre instead of hugging the left edge; block intros shrink to caption
   scale so a block's title stays the dominant line. */
.dshlu-pagecol .dshlu-row { padding: 10px 14px; }
.dshlu-pagecol .dshlu-block .dshlu-intro { font-size: 12px; line-height: 18px; }
.dshlu-pagecol .dshlu-empty, .dshlu-pagecol .dshlu-loading { padding: 24px 14px; text-align: center; }
/* Inside the account block the table reads as a table: one header hairline
   and row separators, instead of a boxed card inside a boxed block. */
.dshlu-pagecol .dshlu-table .dshlu-head { padding-bottom: 8px; border-bottom: 1px solid var(--dsw-alias-border-l2); }
.dshlu-pagecol .dshlu-table .dshlu-row { border: 0; border-bottom: 1px solid var(--dsw-alias-border-l2); border-radius: 0; }
.dshlu-pagecol .dshlu-table .dshlu-row:last-child { border-bottom: 0; }
/* Form fields do not need to stretch across a 1040px block. */
.dshlu-pagecol .dshlu-fields > :first-child, .dshlu-pagecol .dshlu-fields > :nth-child(2) { flex: 0 1 240px; }
`

  // ---- locale dictionaries ----
  var NS = 'dsh-login'
  var zh = {
    'users.nav': '用户管理',
    'users.title': '用户管理',
    'users.intro': '管理本部署的登录账户：新建用户、重置密码、禁用或删除。禁用用户的现有会话会被立即吊销。',
    'account.nav': '账户',
    'account.title': '账户',
    'account.intro': '当前登录的身份。修改密码或账户问题请联系管理员。',
    'project.title': '新建项目工作区',
    'project.intro': '工作区固定建在你自己的目录下，输入项目名即可，不需要选目录。',
    'project.name': '项目名，例如 my-app',
    'project.create': '创建',
    'project.created': '已创建',
    'project.failed': '创建失败',
    'flow.title': '新建工作区',
    'flow.hint': '输入文件夹名（字母、数字、- _ .），会建在你的目录下。',
    'flow.create': '创建并打开',
    'flow.cancel': '取消',
    'account.logout': '退出登录',
    'col.username': '用户名',
    'col.lastLogin': '最后登录',
    'col.status': '状态',
    'col.actions': '操作',
    'stats.accounts': '账户总数',
    'stats.online': '在线',
    'stats.disabled': '已禁用',
    'table.title': '账户列表',
    'table.count': '共 {n} 个',
    'sessions.title': '按用户查看会话',
    'sessions.intro': '按账户列出可见会话：点击用户展开列表，点击会话打开；当前界面未提供会话导航时改为复制会话 ID。',
    'sessions.users': '共 {n} 个用户',
    'sessions.count': '{n} 个会话',
    'sessions.role.owner': '首管理员',
    'sessions.role.admin': '管理员',
    'sessions.role.user': '普通用户',
    'sessions.empty': '暂无可见用户',
    'sessions.noSessions': '该用户暂无会话',
    'sessions.error': '加载会话失败',
    'filter.nav': '会话筛选',
    'filter.intro': '侧边栏只显示选中的用户；切换后会刷新页面。',
    'sessions.filterBy': '侧边栏只显示：',
    'sessions.filterAll': '全部用户（默认）',
    'sessions.running': '运行中',
    'sessions.updatedAt': '更新于',
    'sessions.open': '打开会话',
    'sessions.copied': '已复制会话 ID',
    'sessions.copyFailed': '复制会话 ID 失败',
    'sessions.openFailed': '打开会话失败',
    'access.title': '登录与访问',
    'status.never': '从未登录',
    'role.admin': '管理员',
    'role.user': '用户',
    'status.online': '在线 ×{n}',
    'status.offline': '离线',
    'status.disabled': '已禁用',
    'action.resetPassword': '重置密码',
    'action.disable': '禁用',
    'action.enable': '启用',
    'action.remove': '删除',
    'create.title': '新建用户',
    'create.username': '用户名',
    'create.password': '密码',
    'create.admin': '管理员',
    'create.submit': '创建',
    'dialog.resetTitle': '重置密码',
    'dialog.resetDesc': '为 {username} 设置新密码。重置后该用户的现有会话将被吊销，需要重新登录。',
    'dialog.newPassword': '新密码',
    'dialog.disableTitle': '禁用用户',
    'dialog.disableDesc': '禁用后 {username} 将无法登录，现有会话立即失效；可随时重新启用。',
    'dialog.disableSelf': '注意：这会禁用你自己的账户，确认后你将立即退出登录。',
    'dialog.removeTitle': '删除用户',
    'dialog.removeDesc': '删除 {username} 及其全部账户数据。该操作不可撤销。',
    'dialog.removeAck': '我确认永久删除该用户',
    'dialog.confirm': '确认',
    'dialog.cancel': '取消',
    'error.loadFailed': '加载用户列表失败',
    'hosts.title': '访问白名单 / Trusted Hosts',
    'hosts.intro': '允许访问 /api 的主机（除本机回环）。公网通过 frp/隧道登录成功后会自动加入；可在此手动添加或移除。删除后立即生效。',
    'hosts.empty': '暂无信任的主机',
    'hosts.placeholder': 'host 或 host:port',
    'hosts.add': '添加',
    'hosts.remove': '移除',
    'hosts.removed': '已移除',
    'hosts.added': '已添加',
    'hosts.addFailed': '添加失败',
    'hosts.removeFailed': '移除失败',
    'ws.title': '默认用户工作空间',
    'ws.intro': '开启后，每个普通用户首次访问时自动得到专属工作空间（含一个起步会话），无需手动选择宿主目录。关闭不影响已存在的用户工作空间。',
    'ws.on': '已开启',
    'ws.off': '已关闭',
    'ws.toggleFailed': '切换失败',
    'rwu.title': '远程访问兼容（remote-web-ui）',
    'rwu.intro': '开启后会把 remote-web-ui 的宿主路由打开（enabled:true）、关闭设备配对门槛（requirePairingForLan:false），并在配置了 remoteWebUiPublicBaseUrl 时一并写入，让通过公网 frp/隧道访问的桌面端（模型对话框、历史、写作区）走 dsh-login 的 /api 通道，由 dsh_session 登录态鉴权。未安装该插件时此项无效果。',
    'rwu.on': '已开启',
    'rwu.off': '已关闭',
    'rwu.applied': '已生效于 remote-web-ui',
    'rwu.unregistered': '未检测到 remote-web-ui',
    'rwu.toggleFailed': '切换失败',
    'sidebar.title': '侧边栏显示',
    'sidebar.intro': '开启后，主页面左侧边栏显示「用户管理」入口；关闭后隐藏。',
    'sidebar.hidden': '「用户管理」当前已从左侧边栏隐藏，重新开启即可恢复显示。',
    'sidebar.on': '已显示',
    'sidebar.off': '已隐藏',
    'sidebar.toggleFailed': '切换失败',
  }
  var en = {
    'users.nav': 'Users',
    'users.title': 'User management',
    'users.intro': 'Manage this deployment\'s login accounts: create users, reset passwords, disable or remove them. Disabling a user revokes their live sessions immediately.',
    'account.nav': 'Account',
    'account.title': 'Account',
    'account.intro': 'Your signed-in identity. Contact an administrator for password or account issues.',
    'project.title': 'New project workspace',
    'project.intro': 'Workspaces stay inside your own directory: type a project name, no directory picker.',
    'project.name': 'Project name, e.g. my-app',
    'project.create': 'Create',
    'project.created': 'Created',
    'project.failed': 'Could not create',
    'flow.title': 'New workspace',
    'flow.hint': 'Type a folder name (letters, digits, - _ .); it goes inside your own directory.',
    'flow.create': 'Create and open',
    'flow.cancel': 'Cancel',
    'account.logout': 'Log out',
    'col.username': 'Username',
    'col.lastLogin': 'Last login',
    'col.status': 'Status',
    'col.actions': 'Actions',
    'stats.accounts': 'Accounts',
    'stats.online': 'Online',
    'stats.disabled': 'Disabled',
    'table.title': 'Accounts',
    'table.count': '{n} total',
    'sessions.title': 'Sessions by user',
    'sessions.intro': 'List the visible sessions for each account: click a user to expand, click a session to open it. When the UI offers no session navigation, the session ID is copied instead.',
    'sessions.users': '{n} users',
    'sessions.count': '{n} sessions',
    'sessions.role.owner': 'owner',
    'sessions.role.admin': 'admin',
    'sessions.role.user': 'user',
    'sessions.empty': 'No visible users',
    'sessions.noSessions': 'No sessions for this user',
    'sessions.error': 'Failed to load sessions',
    'filter.nav': 'Session filter',
    'filter.intro': 'The sidebar shows only the selected account; switching reloads the page.',
    'sessions.filterBy': 'Sidebar shows:',
    'sessions.filterAll': 'Everyone (default)',
    'sessions.running': 'running',
    'sessions.updatedAt': 'updated',
    'sessions.open': 'Open session',
    'sessions.copied': 'Session ID copied',
    'sessions.copyFailed': 'Failed to copy session ID',
    'sessions.openFailed': 'Failed to open session',
    'access.title': 'Sign-in & access',
    'status.never': 'never',
    'role.admin': 'admin',
    'role.user': 'user',
    'status.online': 'online ×{n}',
    'status.offline': 'offline',
    'status.disabled': 'disabled',
    'action.resetPassword': 'Reset password',
    'action.disable': 'Disable',
    'action.enable': 'Enable',
    'action.remove': 'Remove',
    'create.title': 'Create user',
    'create.username': 'Username',
    'create.password': 'Password',
    'create.admin': 'Administrator',
    'create.submit': 'Create',
    'dialog.resetTitle': 'Reset password',
    'dialog.resetDesc': 'Set a new password for {username}. Their live sessions are revoked and they must sign in again.',
    'dialog.newPassword': 'New password',
    'dialog.disableTitle': 'Disable user',
    'dialog.disableDesc': '{username} will not be able to sign in and their live sessions end immediately; they can be re-enabled at any time.',
    'dialog.disableSelf': 'Note: this disables your own account — you will be signed out immediately.',
    'dialog.removeTitle': 'Remove user',
    'dialog.removeDesc': 'Remove {username} and all their account data. This cannot be undone.',
    'dialog.removeAck': 'I confirm permanently removing this user',
    'dialog.confirm': 'Confirm',
    'dialog.cancel': 'Cancel',
    'error.loadFailed': 'Failed to load users',
    'hosts.title': 'Allowed hosts / Trusted Hosts',
    'hosts.intro': 'Hosts allowed to reach /api (besides loopback). Public hosts learned after a successful login via frp/tunnel appear here automatically; manage them manually here. Removals take effect immediately.',
    'hosts.empty': 'No trusted hosts yet',
    'hosts.placeholder': 'host or host:port',
    'hosts.add': 'Add',
    'hosts.remove': 'Remove',
    'hosts.removed': 'Removed',
    'hosts.added': 'Added',
    'hosts.addFailed': 'Failed to add',
    'hosts.removeFailed': 'Failed to remove',
    'ws.title': 'Default user workspace',
    'ws.intro': 'When enabled, every non-admin user gets an automatic private workspace (with a starter session) on first access, without manually choosing a host directory. Turning it off does not affect existing user workspaces.',
    'ws.on': 'Enabled',
    'ws.off': 'Disabled',
    'ws.toggleFailed': 'Failed to toggle',
    'rwu.title': 'Remote access compat (remote-web-ui)',
    'rwu.intro': 'When enabled, mounts remote-web-ui\'s host routing (enabled:true) with the device-pairing gate off (requirePairingForLan:false), and writes remoteWebUiPublicBaseUrl when configured, so desktop clients reaching via public frp/tunnel (model dialog, history, composer) ride dsh-login\'s /api channel gated by the dsh_session login cookie. No effect when remote-web-ui is not installed.',
    'rwu.on': 'Enabled',
    'rwu.off': 'Disabled',
    'rwu.applied': 'Applied to remote-web-ui',
    'rwu.unregistered': 'remote-web-ui not detected',
    'rwu.toggleFailed': 'Failed to toggle',
    'sidebar.title': 'Show in sidebar',
    'sidebar.intro': 'When enabled, the app sidebar shows a User management entry; when disabled it is hidden.',
    'sidebar.hidden': 'User management is currently hidden from the app sidebar. Turn this back on to restore it.',
    'sidebar.on': 'Visible',
    'sidebar.off': 'Hidden',
    'sidebar.toggleFailed': 'Failed to toggle',
  }

  // ---- same-origin admin API helpers ----
  async function api(path, method, body) {
    var init = { method: method }
    if (body !== undefined) {
      init.headers = { 'Content-Type': 'application/json' }
      init.body = JSON.stringify(body)
    }
    var res = await fetch(path, init)
    var text = await res.text()
    var data = null
    try { data = text.length > 0 ? JSON.parse(text) : null } catch (err) { /* not JSON */ }
    if (!res.ok) {
      var detail = data !== null && typeof data.error === 'string' && data.error.length > 0 ? data.error : ('HTTP ' + String(res.status))
      throw new Error(detail)
    }
    return data
  }

  async function fetchMe() {
    try {
      // Bounded probe: a stalled connection must not hold the plugin (and
      // with it the whole boot activation audit) open indefinitely.
      var res = await fetch('/api/auth/me', { signal: AbortSignal.timeout(15000) })
      if (!res.ok) return undefined
      var me = await res.json()
      if (me === null || typeof me !== 'object' || typeof me.username !== 'string') return undefined
      return me
    } catch (err) {
      return undefined
    }
  }

  function logout() {
    void fetch('/api/auth/logout', { method: 'POST' }).catch(function () {}).finally(function () {
      window.location.assign('/login')
    })
  }

  function fmtDate(ms) {
    var d = new Date(ms)
    if (isNaN(d.getTime())) return String(ms)
    // Compact minute precision keeps the last-login column narrow.
    return d.toLocaleString(undefined, { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
  }

  /** Last path segment of a cwd, for a compact session row. */
  function baseName(path) {
    var text = String(path)
    var parts = text.split(/[\\/]+/)
    while (parts.length > 0 && parts[parts.length - 1] === '') parts.pop()
    return parts.length > 0 ? parts[parts.length - 1] : text
  }

  /** Short, selectable stand-in when a session has no title. */
  function shortSessionId(sessionId) {
    return sessionId.length > 8 ? sessionId.slice(0, 8) + '…' : sessionId
  }

  /**
   * Error text for the user-sessions endpoint. The host contract uses
   * `{ ok: false, error: { code, message } }`, while the older admin endpoints
   * used a bare `error` string; accept both, then fall back to the HTTP status.
   */
  function failureText(res, data) {
    if (data !== null && typeof data === 'object') {
      var error = data.error
      if (typeof error === 'string' && error.length > 0) return error
      if (error !== null && typeof error === 'object' && typeof error.message === 'string' && error.message.length > 0) return error.message
    }
    return 'HTTP ' + String(res !== null && res !== undefined && res.status !== undefined ? res.status : '?')
  }

  /**
   * Shape-check the user-sessions payload instead of trusting it: one bad row
   * must not blank the block, and unknown roles degrade to 普通用户.
   */
  function normalizeSessionUsers(raw) {
    if (!Array.isArray(raw)) return []
    var users = []
    raw.forEach(function (entry) {
      if (entry === null || typeof entry !== 'object') return
      if (typeof entry.username !== 'string' || entry.username.length === 0) return
      var sessions = []
      if (Array.isArray(entry.sessions)) {
        entry.sessions.forEach(function (session) {
          if (session === null || typeof session !== 'object') return
          if (typeof session.sessionId !== 'string' || session.sessionId.length === 0) return
          sessions.push({
            sessionId: session.sessionId,
            updatedAt: typeof session.updatedAt === 'number' && isFinite(session.updatedAt) ? session.updatedAt : 0,
            running: session.running === true,
            cwd: typeof session.cwd === 'string' && session.cwd.length > 0 ? session.cwd : undefined,
            title: typeof session.title === 'string' && session.title.length > 0 ? session.title : undefined,
          })
        })
      }
      users.push({
        username: entry.username,
        role: entry.role === 'owner' || entry.role === 'admin' ? entry.role : 'user',
        sessions: sessions,
      })
    })
    return users
  }

  /**
   * Admin-only per-user session inventory. Never throws: any HTTP/parse
   * failure resolves to an empty list plus an error notice so the rest of the
   * 用户管理 panel stays usable (a non-admin reaching the settings section,
   * an older host without the route, a proxy HTML error page, …).
   */
  async function loadUserSessions() {
    var res
    try {
      // Bounded like fetchMe: a stalled route must not pin the block loading.
      res = await fetch('/api/auth/admin/user-sessions', { signal: AbortSignal.timeout(15000) })
    } catch (err) {
      return { status: 'error', users: [], error: err instanceof Error ? err.message : String(err) }
    }
    var data = null
    try { data = await res.json() } catch (err) { data = null }
    if (!res.ok || data === null || typeof data !== 'object' || data.ok !== true) {
      return { status: 'error', users: [], error: failureText(res, data) }
    }
    return { status: 'ready', users: normalizeSessionUsers(data.users), error: '' }
  }

  // ---- shared pieces ----
  function Badge(tone, key, t, n) {
    var label = n === undefined ? t(key) : t(key).replace('{n}', String(n))
    return h('span', { className: 'dshlu-badge dshlu-badge--' + tone }, label)
  }

  /** One main-page stat tile: a big number over its caption. */
  function StatTile(t, key, value, tone) {
    return h('div', { className: 'dshlu-stat' + (tone ? ' dshlu-stat--' + tone : '') },
      h('span', { className: 'dshlu-statValue' }, String(value)),
      h('span', { className: 'dshlu-statLabel' }, t(key)))
  }

  function AccountBar(t, me) {
    return h('div', { className: 'dshlu-account' },
      h('div', { className: 'dshlu-account-id' },
        h('span', { className: 'dshlu-account-name' }, me.username),
        h('span', { className: 'dshlu-account-role' }, t(me.isAdmin ? 'role.admin' : 'role.user'))),
      h(Button, { variant: 'outline', size: 'sm', onClick: logout }, t('account.logout')))
  }

  /** Panel id shared by the sidebar icon entry and the main seat. */
  var PANEL_ID = 'dsh-login-users'
  var FILTER_PANEL_ID = 'dsh-login-user-filter'

  /** Sidebar icon for the 用户管理 panel entry (two-person glyph, theme-following). */
  /** Trailing chip on the 会话筛选 row: who the sidebar is limited to. */
  function FilterChip(props) {
    var t = props !== null && props !== undefined && typeof props.t === 'function' ? props.t : function (key) { return key }
    var state = useState('')
    var label = state[0]
    var setLabel = state[1]
    useEffect(function () {
      void fetch('/api/auth/admin/user-sessions', { signal: AbortSignal.timeout(15000) })
        .then(function (res) { return res.json() })
        .then(function (body) {
          var filter = body && typeof body.filter === 'string' ? body.filter : ''
          setLabel(filter === '' ? '' : filter)
        }, function () { /* leave it empty */ })
    }, [])
    if (label === '') return null
    return h('span', { className: 'dshlu-rowchip', title: t('sessions.filterBy') + ' ' + label }, label)
  }

  /**
   * 会话筛选 row: the funnel opens a small account list on hover/click. The
   * click is stopped so the navigation row never switches the main page; the
   * registration, its seat and every filtering rule stay untouched.
   */
  function FilterGlyph(props) {
    var size = props !== null && props !== undefined && typeof props.size === 'number' ? props.size : 16
    var t = props !== null && props !== undefined && typeof props.t === 'function' ? props.t : function (key) { return key }
    var state = useState({ open: false, users: [], filter: '', x: 0, y: 0, h: 0 })
    var pop = state[0]
    var setPop = state[1]
    var timer = useRef(null)
    var stop = function (event) {
      if (event === null || event === undefined) return
      if (typeof event.preventDefault === 'function') event.preventDefault()
      if (typeof event.stopPropagation === 'function') event.stopPropagation()
    }
    var boxRef = useRef(null)
    useEffect(function () {
      var box = boxRef.current
      if (pop.open !== true || box === null || box === undefined || typeof box.addEventListener !== 'function') return undefined
      var onWheel = function (event) {
        var list = box.querySelector('[data-poplist]')
        if (list === null || list === undefined) return
        list.scrollTop = list.scrollTop + event.deltaY
        // non-passive listener, so the page behind stays put
        event.preventDefault()
      }
      box.addEventListener('wheel', onWheel, { passive: false })
      return function () { box.removeEventListener('wheel', onWheel) }
    }, [pop.open])
    useEffect(function () {
      if (pop.open !== true || typeof document === 'undefined') return
      var list = document.querySelector('[data-poplist]')
      if (list === null || list === undefined) return
      var current = pop.filter === '' || pop.filter === undefined ? '' : pop.filter
      var target = list.querySelector('[data-filter-value="' + current + '"]')
      if (target !== null && target !== undefined) {
        // Center the current choice instead of merely revealing it.
        var listBox = list.getBoundingClientRect()
        var itemBox = target.getBoundingClientRect()
        var delta = (itemBox.top - listBox.top) - (list.clientHeight - target.offsetHeight) / 2
        list.scrollTop = Math.max(0, list.scrollTop + delta)
      }
    }, [pop.open, pop.filter])
    var cancelClose = function () {
      if (timer.current !== null && timer.current !== undefined) {
        clearTimeout(timer.current)
        timer.current = null
      }
    }
    var closeSoon = function (event) {
      stop(event)
      cancelClose()
      timer.current = setTimeout(function () {
        setPop({ open: false, users: [], filter: '', x: 0, y: 0, h: 0 })
      }, 220)
    }
    var open = function (event) {
      stop(event)
      cancelClose()
      var rect = event !== null && event !== undefined && event.currentTarget !== undefined && typeof event.currentTarget.getBoundingClientRect === 'function'
        ? event.currentTarget.getBoundingClientRect()
        : { left: 16, bottom: 120 }
      var viewport = typeof window !== 'undefined' && typeof window.innerHeight === 'number' ? window.innerHeight : 800
      var room = viewport - rect.bottom - 24
      var up = room < 280
      var height = Math.max(200, Math.min(up ? rect.top - 24 : room, 420))
      var at = { x: rect.left + 8, y: up ? Math.max(12, rect.top - height - 8) : rect.bottom + 8 }
      setPop({ open: true, users: pop.users, filter: pop.filter, x: at.x, y: at.y, h: height })
      void fetch('/api/auth/admin/user-sessions', { signal: AbortSignal.timeout(15000) })
        .then(function (res) { return res.json() })
        .then(function (body) {
          var rawUsers = body && Array.isArray(body.users) ? body.users : []
          var collator = new Intl.Collator('zh-Hans-CN', { numeric: true, sensitivity: 'base' })
          rawUsers.sort(function (a, b) { return collator.compare(String(a.username), String(b.username)) })
          setPop({
            open: true,
            users: rawUsers,
            filter: body && typeof body.filter === 'string' ? body.filter : '',
            x: at.x,
            y: at.y,
            h: height,
          })
        }, function () { /* keep what we have */ })
    }
    var pick = function (value) {
      return function (event) {
        stop(event)
        void fetch('/api/auth/admin/user-sessions?filter=' + encodeURIComponent(value), { signal: AbortSignal.timeout(15000) })
          .then(function (res) { return res.json() })
          .then(function () { if (typeof window !== 'undefined') window.location.reload() })
      }
    }
    var menu = !pop.open ? null : h('div', {
      className: 'dshlu-popover',
      ref: boxRef,
      style: {
        position: 'fixed',
        left: String(pop.x) + 'px',
        top: String(pop.y) + 'px',
        zIndex: 60,
        maxHeight: String(pop.h || 320) + 'px',
        overflow: 'hidden',
        display: 'flex',
        flexDirection: 'column',
      },
      onClick: stop,
      onMouseEnter: function (event) { stop(event); cancelClose() },
      onMouseLeave: closeSoon,
    },
      h('div', { className: 'dshlu-pophead' }, t('sessions.filterBy')),
      h('div', { className: 'dshlu-poplist', 'data-poplist': '', style: { overflowY: 'auto', maxHeight: String(Math.max(120, (pop.h || 320) - 48)) + 'px', overscrollBehavior: 'contain' } },
      h('button', { type: 'button', className: 'dshlu-popitem', 'data-filter-value': '', onClick: pick('') }, t('sessions.filterAll')),
      pop.users.map(function (user) {
        return h('button', {
          key: user.username,
          type: 'button',
          className: 'dshlu-popitem' + (pop.filter === user.username ? ' dshlu-popitem--active' : ''),
          'data-filter-value': user.username,
          onClick: pick(user.username),
        }, user.username)
      })))
    return h('span', {
      className: 'dshlu-filterbtn',
      onClick: open,
      onMouseEnter: open,
      onMouseLeave: closeSoon,
      role: 'button',
      tabIndex: 0,
      'aria-label': t('filter.nav'),
    },
      h('svg', {
        width: size, height: size, viewBox: '0 0 16 16', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': 'true',
      }, h('path', { d: 'M2.5 3.5h11l-4.2 5v4.2l-2.6 1.3V8.5z' })),
      menu)
  }

  function UsersPanelIcon(props) {
    var size = props && props.size ? props.size : 16
    return h('svg', {
      width: size,
      height: size,
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': 1.6,
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'aria-hidden': 'true',
    },
      h('circle', { cx: '9', cy: '8', r: '3.4' }),
      h('path', { d: 'M3.2 20c.6-3.6 2.9-5.6 5.8-5.6s5.2 2 5.8 5.6' }),
      h('circle', { cx: '17', cy: '9.2', r: '2.6' }),
      h('path', { d: 'M15.8 14.9c2.7.3 4.6 1.9 5 4.7' }))
  }

  /**
   * 侧边栏显示 switch: whether the 用户管理 entry shows in the MAIN-page left
   * sidebar (the entry opens 用户管理 as a full panel). Rendered inside the
   * users panel; the settings-panel section itself is always present, so the
   * switch stays reachable even when the main-sidebar entry is hidden.
   */
  function SidebarCard(props) {
    var t = props.t
    var onSidebarVisible = props.onSidebarVisible
    var enabledState = useState(props.me.usersSidebarVisible !== false)
    var enabled = enabledState[0]
    var setEnabled = enabledState[1]
    var busyState = useState(false)
    var busy = busyState[0]
    var setBusy = busyState[1]
    var errorState = useState('')
    var error = errorState[0]
    var setError = errorState[1]
    var toggle = async function (next) {
      setBusy(true)
      try {
        var data = await api('/api/auth/admin/settings/sidebar', 'POST', { enabled: next })
        // The server value is authoritative (it may have flipped concurrently).
        var applied = data !== null && data.enabled === true
        setEnabled(applied)
        setError('')
        if (onSidebarVisible) onSidebarVisible(applied)
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
      }
      setBusy(false)
    }
    var description = error.length > 0
      ? t('sidebar.toggleFailed') + ': ' + error
      : (enabled ? t('sidebar.intro') : t('sidebar.hidden'))
    var row = h('div', { className: 'dshlu-switchrow' },
      h('div', { className: 'dshlu-switchtext' },
        h('div', { className: 'dshlu-switchlabel' }, t('sidebar.title')),
        h('p', { className: 'dshlu-switchdesc' }, description)),
      h('label', { className: 'dshlu-switch', title: enabled ? t('sidebar.on') : t('sidebar.off') },
        h('input', {
          type: 'checkbox',
          'data-switch': 'sidebar',
          checked: enabled,
          disabled: busy,
          onChange: function (e) { void toggle(e.target.checked) },
        }),
        h('span', { className: 'dshlu-switch-track' }),
        h('span', { className: 'dshlu-switch-knob' })))
    // Main panel: a setting row inside the access block. Settings column: its
    // own card, where the section is a stack of self-contained cards.
    if (props.as === 'row') return h('div', { className: 'dshlu-settingrow' }, row)
    return h('div', { className: 'dshlu-card' }, row)
  }

  /**
   * 按用户查看会话 / Sessions by user: a bordered block inside 用户管理 that
   * lists the sessions the host reports for each visible account. A user row
   * expands its sessions; a session row asks the UI workspace to open it and
   * falls back to copying the session id when that service is unavailable.
   *
   * The block is deliberately self-contained (its own fetch, notice and
   * expand state) and never throws on a bad payload: the admin panel above it
   * must keep working even when this endpoint is missing or forbidden.
   */
  /**
   * Show one account's sessions the way the app itself does: switch the main
   * view to that account's provisioned workspace, so the sidebar renders its
   * own (titled, openable) session list instead of synthetic rows.
   */
  function makeWorkspaceSwitch(ctx, t, setNotice) {
    return function (workspaceId) {
      var workspace = ctx !== null && ctx !== undefined && typeof ctx.get === 'function' ? ctx.get('uiWorkspace') : undefined
      if (workspace === null || workspace === undefined || typeof workspace.openWorkspace !== 'function') {
        setNotice({ kind: 'error', text: t('sessions.noWorkspace') })
        return
      }
      try {
        var result = workspace.openWorkspace(workspaceId)
        if (result !== null && result !== undefined && typeof result.catch === 'function') {
          result.catch(function (err) {
            setNotice({ kind: 'error', text: t('sessions.openFailed') + ': ' + (err instanceof Error ? err.message : String(err)) })
          })
        }
      } catch (err) {
        setNotice({ kind: 'error', text: t('sessions.openFailed') + ': ' + (err instanceof Error ? err.message : String(err)) })
      }
    }
  }

  /** Compact 用户筛选 panel: one selector, no session lists. */
  function FilterPanel(props) {
    var t = props.t
    var state = useState({ users: [], filter: '', error: '' })
    var data = state[0]
    var setData = state[1]
    var refresh = useCallback(function () {
      void fetch('/api/auth/admin/user-sessions', { signal: AbortSignal.timeout(15000) })
        .then(function (res) { return res.json() })
        .then(function (body) {
          var users = body && Array.isArray(body.users) ? body.users : []
          var filter = body && typeof body.filter === 'string' ? body.filter : ''
          setData({ users: users, filter: filter, error: body && body.ok === false ? (body.error && body.error.message) || '' : '' })
        }, function (err) { setData({ users: [], filter: '', error: err instanceof Error ? err.message : String(err) }) })
    }, [])
    useEffect(function () { refresh() }, [refresh])
    var apply = function (value) {
      void fetch('/api/auth/admin/user-sessions?filter=' + encodeURIComponent(value), { signal: AbortSignal.timeout(15000) })
        .then(function (res) { return res.json() })
        .then(function () { if (typeof window !== 'undefined') window.location.reload() },
          function (err) { setData({ users: data.users, filter: data.filter, error: err instanceof Error ? err.message : String(err) }) })
    }
    return h('div', { className: 'dshlu-section' },
      h('h2', { className: 'dshlu-title' }, t('sessions.title')),
      h('p', { className: 'dshlu-intro' }, t('filter.intro')),
      h('label', { className: 'dshlu-filter' },
        h('span', null, t('sessions.filterBy')),
        h('select', {
          'data-view-filter': '',
          value: data.filter,
          onChange: function (e) { apply(e.target.value) },
        },
          h('option', { value: '' }, t('sessions.filterAll')),
          data.users.map(function (user) { return h('option', { key: user.username, value: user.username }, user.username) }))),
      data.error !== '' ? h('p', { className: 'dshlu-notice dshlu-notice--error' }, data.error) : null)
  }

  function SessionsByUser(props) {
    var t = props.t
    var ctx = props.ctx
    var isBlock = props.layout === 'main'

    var dataState = useState({ status: 'loading', users: [], error: '' })
    var data = dataState[0]
    var setData = dataState[1]
    var openState = useState('')
    var openUser = openState[0]
    var setOpenUser = openState[1]
    var noticeState = useState({ kind: '', text: '' })
    var notice = noticeState[0]
    var setNotice = noticeState[1]

    var refresh = useCallback(function () {
      void loadUserSessions().then(function (next) {
        setData(next)
        // Drop the expanded row when its user disappeared from the payload.
        setOpenUser(function (current) {
          var stillThere = next.users.some(function (u) { return u.username === current })
          return stillThere ? current : ''
        })
      })
    }, [])
    useEffect(function () { refresh() }, [refresh])
    var switchWorkspace = makeWorkspaceSwitch(ctx, t, setNotice)
    var filterState = useState('')
    var viewFilter = filterState[0]
    var setViewFilter = filterState[1]
    var applyViewFilter = function (username) {
      setViewFilter(username)
      void api('/api/auth/admin/view-filter', 'POST', { username: username === '' ? null : username }).then(function (result) {
        if (result.ok !== true) {
          setNotice({ kind: 'error', text: (result.error && result.error.message) || t('sessions.error') })
          return
        }
        // The sidebar is fed by a live stream; reload so it re-baselines under
        // the new filter.
        if (typeof window !== 'undefined' && typeof window.location.reload === 'function') window.location.reload()
      }, function (failure) {
        setNotice({ kind: 'error', text: (failure instanceof Error ? failure.message : String(failure)) })
      })
    }
    var filterSelect = h('label', { className: 'dshlu-filter' },
      h('span', null, t('sessions.filterBy')),
      h('select', {
        'data-view-filter': '',
        value: viewFilter,
        onChange: function (e) { applyViewFilter(e.target.value) },
      },
        h('option', { value: '' }, t('sessions.filterAll')),
        (data.users || []).map(function (user) {
          return h('option', { key: user.username, value: user.username }, user.username)
        })))

    var copySessionId = function (sessionId) {
      var clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined
      if (clipboard === null || clipboard === undefined || typeof clipboard.writeText !== 'function') {
        setNotice({ kind: 'error', text: t('sessions.copyFailed') })
        return
      }
      void clipboard.writeText(sessionId).then(function () {
        setNotice({ kind: 'success', text: t('sessions.copied') + ' · ' + sessionId })
      }, function () {
        setNotice({ kind: 'error', text: t('sessions.copyFailed') })
      })
    }

    var openSession = function (sessionId) {
      var workspace = ctx !== null && ctx !== undefined && typeof ctx.get === 'function' ? ctx.get('uiWorkspace') : undefined
      if (workspace !== null && workspace !== undefined && typeof workspace.openSession === 'function') {
        try {
          var result = workspace.openSession(sessionId)
          if (result !== null && result !== undefined && typeof result.catch === 'function') {
            result.catch(function (err) {
              setNotice({ kind: 'error', text: t('sessions.openFailed') + ': ' + (err instanceof Error ? err.message : String(err)) })
            })
          }
        } catch (err) {
          setNotice({ kind: 'error', text: t('sessions.openFailed') + ': ' + (err instanceof Error ? err.message : String(err)) })
        }
        return
      }
      copySessionId(sessionId)
    }

    var roleTone = function (role) {
      return role === 'owner' || role === 'admin' ? 'admin' : 'muted'
    }

    var renderSession = function (session) {
      var label = session.title !== undefined ? session.title : shortSessionId(session.sessionId)
      return h('button', {
        key: session.sessionId,
        type: 'button',
        className: 'dshlu-sessionrow',
        'data-session': session.sessionId,
        title: t('sessions.open') + ' · ' + session.sessionId,
        onClick: function () { openSession(session.sessionId) },
      },
        h('span', { className: 'dshlu-sessionhead' },
          h('span', { className: 'dshlu-sessiontitle' }, label),
          session.running ? Badge('online', 'sessions.running', t) : null),
        h('span', { className: 'dshlu-sessionmeta' },
          h('span', null, t('sessions.updatedAt') + ' ' + fmtDate(session.updatedAt)),
          session.cwd !== undefined ? h('code', { className: 'dshlu-sessioncwd' }, baseName(session.cwd)) : null))
    }

    var renderUser = function (user) {
      var open = openUser === user.username
      var body = null
      if (open) {
        body = user.sessions.length === 0
          ? h('div', { className: 'dshlu-empty' }, t('sessions.noSessions'))
          : h('div', { className: 'dshlu-sessions' }, user.sessions.map(renderSession))
      }
      return h('div', { key: user.username, className: 'dshlu-user' },
        h('button', {
          type: 'button',
          className: 'dshlu-userrow',
          'data-user': user.username,
          'aria-expanded': open ? 'true' : 'false',
          onClick: function () {
            setOpenUser(open ? '' : user.username)
            setNotice({ kind: '', text: '' })
          },
        },
          h('span', { className: 'dshlu-avatar', 'aria-hidden': 'true' }, user.username.slice(0, 1).toUpperCase()),
          h('span', { className: 'dshlu-name' }, user.username),
          Badge(roleTone(user.role), 'sessions.role.' + user.role, t),
          h('span', { className: 'dshlu-usermeta' }, t('sessions.count').replace('{n}', String(user.sessions.length))),
          h('span', { className: 'dshlu-userchevron', 'aria-hidden': 'true' }, open ? '−' : '+')),
        user.workspaceId === undefined ? null : h('div', { className: 'dshlu-useractions' },
          h(Button, {
            variant: 'ghost',
            size: 'sm',
            'data-workspace-switch': user.username,
            onClick: function () { switchWorkspace(user.workspaceId) },
          }, t('sessions.view'))),
        body)
    }

    var noticeLine = notice.text.length > 0
      ? h('p', { className: 'dshlu-notice dshlu-notice--' + notice.kind }, notice.text)
      : null

    var body
    if (data.status === 'loading') {
      body = h('div', { className: 'dshlu-loading' }, '…')
    } else if (data.status === 'error') {
      body = h('p', { className: 'dshlu-notice dshlu-notice--error' }, t('sessions.error') + ': ' + data.error)
    } else if (data.users.length === 0) {
      body = h('div', { className: 'dshlu-empty' }, t('sessions.empty'))
    } else {
      body = h('div', { className: 'dshlu-userlist' }, data.users.map(renderUser))
    }

    var loadNote = data.status === 'ready'
      ? h('span', { className: 'dshlu-blockNote' }, t('sessions.users').replace('{n}', String(data.users.length)))
      : null
    var intro = h('p', { className: 'dshlu-intro' }, t('sessions.intro'))

    // Main panel: one more titled section on the page. Settings column: a
    // compact card in the existing stack.
    if (isBlock) {
      return h('section', { className: 'dshlu-block', 'data-block': 'sessions' },
        h('div', { className: 'dshlu-blockHead' },
          h('h2', { className: 'dshlu-blockTitle' }, t('sessions.title')),
          loadNote),
        intro,
        filterSelect,
        noticeLine,
        body)
    }
    return h('div', { className: 'dshlu-card', 'data-block': 'sessions' },
      h('h3', null, t('sessions.title')),
      intro,
      filterSelect,
      noticeLine,
      body)
  }

  /** Ordinary-user section: identity + logout. */
  /**
   * Ordinary accounts cannot browse the host filesystem (that is the owner's
   * privilege), so they create a project workspace by NAME under their own
   * directory: <workspaces>/<username>/<name>.
   */
  function ProjectCard(props) {
    var t = props.t
    var nameState = useState('')
    var name = nameState[0]
    var setName = nameState[1]
    var noticeState = useState({ kind: '', text: '' })
    var notice = noticeState[0]
    var setNotice = noticeState[1]
    var busyState = useState(false)
    var busy = busyState[0]
    var setBusy = busyState[1]
    var nameRef = useRef(null)
    useEffect(function () {
      if (typeof document === 'undefined') return undefined
      var timer = setInterval(function () {
        var field = nameRef.current || document.querySelector('input[data-autofocus="workspace-name"]')
        if (field !== null && field !== undefined && typeof field.focus === 'function') {
          field.focus()
          clearInterval(timer)
        }
      }, 40)
      return function () { clearInterval(timer) }
    }, [])
    var create = function (event) {
      if (event !== undefined && event.preventDefault !== undefined) event.preventDefault()
      if (busy || name.trim() === '') return
      setBusy(true)
      setNotice({ kind: '', text: '' })
      void api('/api/auth/workspaces', 'POST', { name: name.trim() }).then(function (result) {
        setBusy(false)
        if (result.ok !== true) {
          setNotice({ kind: 'error', text: (result.error && result.error.message) || t('project.failed') })
          return
        }
        setName('')
        setNotice({ kind: 'success', text: t('project.created') + ' · ' + (result.path || name.trim()) })
      }, function (err) {
        setBusy(false)
        setNotice({ kind: 'error', text: t('project.failed') + ': ' + (err instanceof Error ? err.message : String(err)) })
      })
    }
    return h('section', { className: 'dshlu-card dshlu-project' },
      h('h2', { className: 'dshlu-title' }, t('project.title')),
      h('p', { className: 'dshlu-intro' }, t('project.intro')),
      h('form', { className: 'dshlu-fields', onSubmit: create },
        h(Input, {
          ref: nameRef,
          autoFocus: true,
          'data-autofocus': 'workspace-name',
          'data-modal-autofocus': '',
          placeholder: t('project.name'),
          value: name,
          autoComplete: 'off',
          onChange: function (e) { setName(e.target.value) },
        }),
        h(Button, { variant: 'primary', size: 'sm', type: 'submit', disabled: busy }, t('project.create'))),
      h('p', { className: 'dshlu-notice' + (notice.kind === 'error' ? ' dshlu-notice--error' : notice.kind === 'success' ? ' dshlu-notice--success' : '') }, notice.text))
  }


  /**
   * Directory-flow occupant for ordinary accounts: instead of browsing the
   * host filesystem, the picker asks for a folder name and creates it inside
   * the account's own workspace directory. The native owner registers the
   * workspace from the path this returns (`onPicked`), exactly like the browse
   * flow — this only replaces how the path is chosen.
   */
  function NamedFolderFlow(props) {
    var t = props.t
    var nameState = useState('')
    var name = nameState[0]
    var setName = nameState[1]
    var errState = useState('')
    var err = errState[0]
    var setErr = errState[1]
    var busyState = useState(false)
    var busy = busyState[0]
    var setBusy = busyState[1]
    var nameRef = useRef(null)
    // The occupant stays mounted between opens: clear the previous attempt, or
    // the second create is stuck behind a stale busy/error state.
    useEffect(function () {
      if (props.open !== true) return
      setBusy(false)
      setErr('')
      setName('')
    }, [props.open])
    // Focus the name field after the dialog settles. Layered targets because
    // neither React's autoFocus nor a single attribute survives every modal
    // implementation this bundle can load: ref → our marker → our form's input.
    useEffect(function () {
      if (props.open !== true || typeof document === 'undefined') return undefined
      var tries = 0
      var timer = setInterval(function () {
        var field = nameRef.current
          || document.querySelector('input[data-modal-autofocus]')
          || document.querySelector('.dshlu-flow input')
        if (field !== null && field !== undefined && typeof field.focus === 'function') {
          if (document.activeElement !== field) {
            try { field.focus({ preventScroll: true }) } catch { field.focus() }
          }
          if (document.activeElement === field) { clearInterval(timer); return }
        }
        tries += 1
        if (tries > 40) clearInterval(timer)
      }, 50)
      return function () { clearInterval(timer) }
    }, [props.open])

    if (props.open !== true) return null
    var submit = function (event) {
      if (event !== undefined && event.preventDefault !== undefined) event.preventDefault()
      if (busy === true || name.trim() === '') return
      setBusy(true)
      setErr('')
      void api('/api/auth/workspaces', 'POST', { name: name.trim(), pathOnly: true }).then(function (result) {
        if (result.ok !== true) {
          setBusy(false)
          setErr((result.error && result.error.message) || t('project.failed'))
          return
        }
        props.onPicked(result.path)
      }, function (failure) {
        setBusy(false)
        setErr(t('project.failed') + ': ' + (failure instanceof Error ? failure.message : String(failure)))
      })
    }
    return h(Modal, {
      open: true,
      onClose: function () { props.onCancel() },
      title: t('flow.title'),
      closeLabel: t('flow.cancel'),
    },
      h('form', { className: 'dshlu-flow', onSubmit: submit },
        h('p', { className: 'dshlu-intro' }, t('flow.hint')),
        h(Input, {
          placeholder: t('project.name'),
          value: name,
          autoComplete: 'off',
          onChange: function (e) { setName(e.target.value) },
        }),
        err !== '' ? h('p', { className: 'dshlu-notice dshlu-notice--error' }, err) : null,
        h('div', { className: 'dshlu-flowactions' },
          h(Button, { variant: 'outline', size: 'sm', type: 'button', onClick: function () { props.onCancel() } }, t('flow.cancel')),
          h(Button, { variant: 'primary', size: 'sm', type: 'submit', disabled: busy || name.trim() === '' }, t('flow.create')))))
  }

  function AccountPanel(props) {
    var t = props.t
    return h('div', { className: 'dshlu-section' },
      h('h2', { className: 'dshlu-title' }, t('account.title')),
      h('p', { className: 'dshlu-intro' }, t('account.intro')),
      AccountBar(t, props.me),
      h(ProjectCard, { t: t }))
  }

  /** Admin section: user table + create card + dialogs + account bar. */
  function UsersPanel(props) {
    var t = props.t
    var me = props.me
    // Two presentations share this panel: the settings column (compact stack
    // of cards, 720px cap) and the MAIN panel page (full-width blocks).
    var main = props.layout === 'main'

    var listState = useState({ status: 'loading', users: [], error: '' })
    var list = listState[0]
    var setList = listState[1]

    var noticeState = useState({ kind: '', text: '' })
    var notice = noticeState[0]
    var setNotice = noticeState[1]

    var resetForState = useState(null)
    var resetFor = resetForState[0]
    var setResetFor = resetForState[1]
    var resetPwState = useState('')
    var resetPw = resetPwState[0]
    var setResetPw = resetPwState[1]

    var disableForState = useState(null)
    var disableFor = disableForState[0]
    var setDisableFor = disableForState[1]

    var removeForState = useState(null)
    var removeFor = removeForState[0]
    var setRemoveFor = removeForState[1]
    var removeAckState = useState(false)
    var removeAck = removeAckState[0]
    var setRemoveAck = removeAckState[1]

    var createUsernameState = useState('')
    var createUsername = createUsernameState[0]
    var setCreateUsername = createUsernameState[1]
    var createPasswordState = useState('')
    var createPassword = createPasswordState[0]
    var setCreatePassword = createPasswordState[1]
    var createAdminState = useState(false)
    var createAdmin = createAdminState[0]
    var setCreateAdmin = createAdminState[1]

    var hostsState = useState({ status: 'loading', hosts: [], error: '' })
    var hosts = hostsState[0]
    var setHosts = hostsState[1]
    var hostInputState = useState('')
    var hostInput = hostInputState[0]
    var setHostInput = hostInputState[1]

    var wsState = useState({ status: 'loading', enabled: true, error: '' })
    var ws = wsState[0]
    var setWs = wsState[1]
    var wsBusyState = useState(false)
    var wsBusy = wsBusyState[0]
    var setWsBusy = wsBusyState[1]

    var rwuState = useState({ status: 'loading', enabled: true, error: '' })
    var rwu = rwuState[0]
    var setRwu = rwuState[1]
    var rwuBusyState = useState(false)
    var rwuBusy = rwuBusyState[0]
    var setRwuBusy = rwuBusyState[1]

    var refresh = useCallback(async function () {
      try {
        var data = await api('/api/auth/admin/users', 'GET')
        setList({ status: 'ready', users: Array.isArray(data.users) ? data.users : [], error: '' })
      } catch (err) {
        setList({ status: 'error', users: [], error: err instanceof Error ? err.message : String(err) })
      }
    }, [])

    useEffect(function () {
      void refresh()
      var timer = setInterval(function () { void refresh() }, 20000)
      return function () { clearInterval(timer) }
    }, [refresh])

    var refreshHosts = useCallback(async function () {
      try {
        var data = await api('/api/auth/admin/hosts', 'GET')
        setHosts({ status: 'ready', hosts: Array.isArray(data.hosts) ? data.hosts : [], error: '' })
      } catch (err) {
        setHosts({ status: 'error', hosts: [], error: err instanceof Error ? err.message : String(err) })
      }
    }, [])
    useEffect(function () { void refreshHosts() }, [refreshHosts])

    var refreshWs = useCallback(async function () {
      try {
        var data = await api('/api/auth/admin/settings/default-workspace', 'GET')
        setWs({ status: 'ready', enabled: data !== null && data.enabled === true, error: '' })
      } catch (err) {
        setWs({ status: 'error', enabled: true, error: err instanceof Error ? err.message : String(err) })
      }
    }, [])
    useEffect(function () { void refreshWs() }, [refreshWs])

    var toggleWs = async function (enabled) {
      setWsBusy(true)
      try {
        var data = await api('/api/auth/admin/settings/default-workspace', 'POST', { enabled: enabled })
        setWs({ status: 'ready', enabled: data !== null && data.enabled === true, error: '' })
        setNotice({ kind: 'success', text: enabled ? t('ws.on') : t('ws.off') })
      } catch (err) {
        setWs({ status: 'error', enabled: enabled, error: err instanceof Error ? err.message : String(err) })
        setNotice({ kind: 'error', text: t('ws.toggleFailed') + ': ' + (err instanceof Error ? err.message : String(err)) })
      }
      setWsBusy(false)
    }

    var refreshRwu = useCallback(async function () {
      try {
        var data = await api('/api/auth/admin/settings/remote-web-ui-compat', 'GET')
        setRwu({ status: 'ready', enabled: data !== null && data.enabled === true, error: '' })
      } catch (err) {
        setRwu({ status: 'error', enabled: true, error: err instanceof Error ? err.message : String(err) })
      }
    }, [])
    useEffect(function () { void refreshRwu() }, [refreshRwu])

    var toggleRwu = async function (enabled) {
      setRwuBusy(true)
      try {
        var data = await api('/api/auth/admin/settings/remote-web-ui-compat', 'POST', { enabled: enabled })
        setRwu({ status: 'ready', enabled: data !== null && data.enabled === true, error: '' })
        if (data !== null && data.applied === 'ok') setNotice({ kind: 'success', text: enabled ? t('rwu.on') + ' · ' + t('rwu.applied') : t('rwu.off') + ' · ' + t('rwu.applied') })
        else if (data !== null && data.applied === 'unregistered') setNotice({ kind: 'success', text: enabled ? t('rwu.on') + ' · ' + t('rwu.unregistered') : t('rwu.off') + ' · ' + t('rwu.unregistered') })
        else setNotice({ kind: 'success', text: enabled ? t('rwu.on') : t('rwu.off') })
      } catch (err) {
        setRwu({ status: 'error', enabled: enabled, error: err instanceof Error ? err.message : String(err) })
        setNotice({ kind: 'error', text: t('rwu.toggleFailed') + ': ' + (err instanceof Error ? err.message : String(err)) })
      }
      setRwuBusy(false)
    }

    var run = async function (action, successKey) {
      try {
        await action()
        setNotice({ kind: 'success', text: t(successKey) })
      } catch (err) {
        setNotice({ kind: 'error', text: err instanceof Error ? err.message : String(err) })
      }
      setResetFor(null); setDisableFor(null); setRemoveFor(null); setRemoveAck(false)
      await refresh()
    }

    var table
    if (list.status === 'loading') {
      table = h('div', { className: 'dshlu-loading' }, '…')
    } else if (list.status === 'error') {
      table = h('div', { className: 'dshlu-empty' }, t('error.loadFailed') + ': ' + list.error)
    } else if (list.users.length === 0) {
      table = h('div', { className: 'dshlu-empty' }, '—')
    } else {
      table = h('div', { className: 'dshlu-table' },
        h('div', { className: 'dshlu-head' },
          h('div', null, t('col.username')),
          h('div', null, t('col.lastLogin')),
          h('div', null, t('col.status')),
          h('div', null, t('col.actions'))),
        list.users.slice().sort(function (a, b) {
          return new Intl.Collator('zh-Hans-CN', { numeric: true, sensitivity: 'base' }).compare(String(a.username), String(b.username))
        }).map(function (u) {
          return h('div', { key: u.username, className: 'dshlu-row' + (u.disabled ? ' dshlu-row--disabled' : '') },
            h('div', { className: 'dshlu-cell dshlu-name' },
              h('span', { className: 'dshlu-avatar', 'aria-hidden': 'true' }, u.username.slice(0, 1).toUpperCase()),
              u.username,
              u.isAdmin ? Badge('admin', 'role.admin', t) : null),
            h('div', { className: 'dshlu-cell dshlu-cell--login', title: u.lastLoginAt !== null && u.lastLoginAt !== undefined ? fmtDate(u.lastLoginAt) : undefined },
              u.lastLoginAt !== null && u.lastLoginAt !== undefined ? fmtDate(u.lastLoginAt) : t('status.never')),
            h('div', { className: 'dshlu-cell dshlu-cell--status' },
              u.onlineSessions > 0 ? Badge('online', 'status.online', t, u.onlineSessions) : Badge('muted', 'status.offline', t),
              u.disabled ? Badge('disabled', 'status.disabled', t) : null),
            h('div', { className: 'dshlu-cell dshlu-cell--actions' },
              h(Button, { variant: 'ghost', size: 'sm', onClick: function () { setResetFor(u.username); setResetPw('') } }, t('action.resetPassword')),
              h(Button, { variant: 'ghost', size: 'sm', onClick: function () { setDisableFor(u.username) } }, t(u.disabled ? 'action.enable' : 'action.disable')),
              h(Button, { variant: 'ghost', size: 'sm', className: 'dshlu-danger', onClick: function () { setRemoveFor(u.username); setRemoveAck(false) } }, t('action.remove'))))
        }))
    }

    var createForm = h('form', {
      className: 'dshlu-fields',
      onSubmit: function (e) {
        e.preventDefault()
        if (createUsername.length === 0 || createPassword.length === 0) return
        void run(async function () {
          await api('/api/auth/admin/users', 'POST', { username: createUsername, password: createPassword, isAdmin: createAdmin })
          setCreateUsername(''); setCreatePassword(''); setCreateAdmin(false)
        }, 'create.title')
      },
    },
      h(Input, { placeholder: t('create.username'), value: createUsername, autoComplete: 'off', onChange: function (e) { setCreateUsername(e.target.value) } }),
      h(Input, { placeholder: t('create.password'), value: createPassword, type: 'password', autoComplete: 'new-password', onChange: function (e) { setCreatePassword(e.target.value) } }),
      h('label', { className: 'dshlu-check' },
        h('input', { type: 'checkbox', checked: createAdmin, onChange: function (e) { setCreateAdmin(e.target.checked) } }),
        t('create.admin')),
      h(Button, { variant: 'primary', size: 'sm', type: 'submit', disabled: createUsername.length === 0 || createPassword.length === 0 }, t('create.submit')))

    var createCard = h('div', { className: 'dshlu-card' },
      h('h3', null, t('create.title')),
      createForm)

    // Per-user session browser: the same component renders as a titled block
    // in the main page and as a card in the settings column.

    var resetDialog = h(Modal, {
      open: resetFor !== null,
      onClose: function () { setResetFor(null) },
      title: t('dialog.resetTitle'),
      closeLabel: t('dialog.cancel'),
      description: resetFor !== null ? t('dialog.resetDesc').replace('{username}', resetFor) : undefined,
      footer: h(React.Fragment, null,
        h(Button, { variant: 'outline', size: 'sm', onClick: function () { setResetFor(null) } }, t('dialog.cancel')),
        h(Button, {
          variant: 'primary', size: 'sm', disabled: resetPw.length === 0,
          onClick: function () {
            var username = resetFor
            var password = resetPw
            void run(async function () { await api('/api/auth/admin/users/password', 'POST', { username: username, password: password }) }, 'action.resetPassword')
          },
        }, t('dialog.confirm')),
      ),
    },
      h('div', { className: 'dshlu-dialog-fields' },
        h(Input, {
          placeholder: t('dialog.newPassword'), value: resetPw, type: 'password', autoComplete: 'new-password',
          onChange: function (e) { setResetPw(e.target.value) },
        })))

    var disableDialog = h(Modal, {
      open: disableFor !== null,
      onClose: function () { setDisableFor(null) },
      title: t('dialog.disableTitle'),
      closeLabel: t('dialog.cancel'),
      footer: h(React.Fragment, null,
        h(Button, { variant: 'outline', size: 'sm', onClick: function () { setDisableFor(null) } }, t('dialog.cancel')),
        h(Button, {
          variant: 'primary', size: 'sm',
          onClick: function () {
            var username = disableFor
            var target = list.users.find(function (u) { return u.username === username })
            var disabled = !(target !== undefined && target.disabled)
            void run(async function () { await api('/api/auth/admin/users/disable', 'POST', { username: username, disabled: disabled }) }, 'action.' + (disabled ? 'disable' : 'enable'))
          },
        }, t('dialog.confirm')),
      ),
    },
      h('div', { className: 'dshlu-dialog-fields' },
        h('p', { className: 'dshlu-dialog-desc' }, disableFor !== null ? t('dialog.disableDesc').replace('{username}', disableFor) : ''),
        disableFor === me.username ? h('p', { className: 'dshlu-dialog-desc dshlu-danger' }, t('dialog.disableSelf')) : null))

    var removeDialog = h(RiskConfirmation, {
      open: removeFor !== null,
      title: t('dialog.removeTitle'),
      description: removeFor !== null ? t('dialog.removeDesc').replace('{username}', removeFor) : '',
      acknowledgeLabel: t('dialog.removeAck'),
      cancelLabel: t('dialog.cancel'),
      confirmLabel: t('action.remove'),
      acknowledged: removeAck,
      onAcknowledgedChange: function (v) { setRemoveAck(v) },
      onCancel: function () { setRemoveFor(null); setRemoveAck(false) },
      onConfirm: function () {
        var username = removeFor
        void run(async function () { await api('/api/auth/admin/users/remove', 'POST', { username: username }) }, 'action.remove')
      },
    })

    var hostsIntro = h('p', { className: 'dshlu-intro' }, t('hosts.intro'))
    var hostsList = hosts.status === 'loading'
      ? h('div', { className: 'dshlu-loading' }, '…')
      : hosts.status === 'error'
        ? h('div', { className: 'dshlu-empty' }, hosts.error)
        : hosts.hosts.length === 0
          ? h('div', { className: 'dshlu-empty' }, t('hosts.empty'))
          : h('div', { className: 'dshlu-hostlist' }, hosts.hosts.map(function (hst) {
              return h('div', { key: hst, className: 'dshlu-hostrow' },
                h('code', null, hst),
                h(Button, { variant: 'ghost', size: 'sm', className: 'dshlu-danger', onClick: function () {
                  void (async function () {
                    try { await api('/api/auth/admin/hosts', 'DELETE', { host: hst }); setNotice({ kind: 'success', text: t('hosts.removed') }) }
                    catch (err) { setNotice({ kind: 'error', text: (err instanceof Error ? err.message : String(err)) + ' (' + t('hosts.removeFailed') + ')' }) }
                    void refreshHosts()
                  })()
                } }, t('hosts.remove')))
            }))
    var hostsForm = h('form', { className: 'dshlu-fields', onSubmit: function (e) {
      e.preventDefault()
      if (hostInput.length === 0) return
      var value = hostInput
      void (async function () {
        try { await api('/api/auth/admin/hosts', 'POST', { host: value }); setHostInput(''); setNotice({ kind: 'success', text: t('hosts.added') }) }
        catch (err) { setNotice({ kind: 'error', text: (err instanceof Error ? err.message : String(err)) + ' (' + t('hosts.addFailed') + ')' }) }
        void refreshHosts()
      })()
    } },
      h(Input, { placeholder: t('hosts.placeholder'), value: hostInput, autoComplete: 'off', onChange: function (e) { setHostInput(e.target.value) } }),
      h(Button, { variant: 'primary', size: 'sm', type: 'submit', disabled: hostInput.length === 0 }, t('hosts.add')))

    var hostsCard = h('div', { className: 'dshlu-card' },
      h('h3', null, t('hosts.title')),
      hostsIntro,
      hostsList,
      hostsForm)

    var wsEnabled = ws.status === 'ready' ? ws.enabled : true
    var wsRow = h('div', { className: 'dshlu-switchrow' },
      h('div', { className: 'dshlu-switchtext' },
        h('div', { className: 'dshlu-switchlabel' }, t('ws.title')),
        h('p', { className: 'dshlu-switchdesc' }, ws.status === 'error' ? t('ws.toggleFailed') + ': ' + ws.error : t('ws.intro'))),
      h('label', { className: 'dshlu-switch', title: wsEnabled ? t('ws.on') : t('ws.off') },
        h('input', {
          type: 'checkbox',
          checked: wsEnabled,
          disabled: wsBusy || ws.status === 'loading',
          onChange: function (e) { void toggleWs(e.target.checked) },
        }),
        h('span', { className: 'dshlu-switch-track' }),
        h('span', { className: 'dshlu-switch-knob' })))

    var rwuEnabled = rwu.status === 'ready' ? rwu.enabled : true
    var rwuRow = h('div', { className: 'dshlu-switchrow' },
      h('div', { className: 'dshlu-switchtext' },
        h('div', { className: 'dshlu-switchlabel' }, t('rwu.title')),
        h('p', { className: 'dshlu-switchdesc' }, rwu.status === 'error' ? t('rwu.toggleFailed') + ': ' + rwu.error : t('rwu.intro'))),
      h('label', { className: 'dshlu-switch', title: rwuEnabled ? t('rwu.on') : t('rwu.off') },
        h('input', {
          type: 'checkbox',
          checked: rwuEnabled,
          disabled: rwuBusy || rwu.status === 'loading',
          onChange: function (e) { void toggleRwu(e.target.checked) },
        }),
        h('span', { className: 'dshlu-switch-track' }),
        h('span', { className: 'dshlu-switch-knob' })))

    // A switch card in the settings column becomes a hairline-separated
    // setting row inside the main panel's access block.
    var wrapSwitch = function (row) {
      return main
        ? h('div', { className: 'dshlu-settingrow' }, row)
        : h('div', { className: 'dshlu-card' }, row)
    }
    var wsCard = wrapSwitch(wsRow)
    var rwuCard = wrapSwitch(rwuRow)
    var sidebarCard = SidebarCard({ t: t, me: me, onSidebarVisible: props.onSidebarVisible, as: main ? 'row' : '' })
    var noticeLine = notice.text.length > 0
      ? h('p', { className: 'dshlu-notice dshlu-notice--' + notice.kind }, notice.text)
      : null

    // Main panel: the sidebar entry opens 用户管理 as a whole page, so it
    // renders the page shell — a hero, stat tiles, then titled blocks (table,
    // create, trusted hosts, sign-in settings). The settings column keeps the
    // compact single stack below.
    if (main) {
      var statsRow = null
      if (list.status === 'ready') {
        var onlineUsers = 0
        var disabledUsers = 0
        list.users.forEach(function (u) {
          if (u.onlineSessions > 0) onlineUsers += 1
          if (u.disabled) disabledUsers += 1
        })
        statsRow = h('div', { className: 'dshlu-stats' },
          StatTile(t, 'stats.accounts', list.users.length, ''),
          StatTile(t, 'stats.online', onlineUsers, onlineUsers > 0 ? 'success' : 'muted'),
          StatTile(t, 'stats.disabled', disabledUsers, disabledUsers > 0 ? 'warn' : 'muted'))
      }
      var accountBlock = h('section', { className: 'dshlu-block' },
        h('div', { className: 'dshlu-blockHead' },
          h('h2', { className: 'dshlu-blockTitle' }, t('table.title')),
          list.status === 'ready'
            ? h('span', { className: 'dshlu-blockNote' }, t('table.count').replace('{n}', String(list.users.length)))
            : null),
        table)
      var createBlock = h('section', { className: 'dshlu-block' },
        h('div', { className: 'dshlu-blockHead' },
          h('h2', { className: 'dshlu-blockTitle' }, t('create.title'))),
        createForm)
      var hostsBlock = h('section', { className: 'dshlu-block' },
        h('div', { className: 'dshlu-blockHead' },
          h('h2', { className: 'dshlu-blockTitle' }, t('hosts.title'))),
        hostsIntro,
        hostsList,
        hostsForm)
      var accessBlock = h('section', { className: 'dshlu-block dshlu-block--rows' },
        h('div', { className: 'dshlu-blockHead' },
          h('h2', { className: 'dshlu-blockTitle' }, t('access.title'))),
        wsCard,
        rwuCard,
        sidebarCard)
      return h('div', { className: 'dshlu-page' },
        h('div', { className: 'dshlu-pagecol' },
          h('header', { className: 'dshlu-hero' },
            h('h1', { className: 'dshlu-heroTitle' }, t('users.title')),
            h('p', { className: 'dshlu-heroLede' }, t('users.intro'))),
          statsRow,
          noticeLine,
          accountBlock,
  
          createBlock,
          hostsBlock,
          accessBlock,
          AccountBar(t, me),
          resetDialog,
          disableDialog,
          removeDialog))
    }

    return h('div', { className: 'dshlu-section' },
      h('h2', { className: 'dshlu-title' }, t('users.title')),
      h('p', { className: 'dshlu-intro' }, t('users.intro')),
      noticeLine,
      table,

      createCard,
      wsCard,
      rwuCard,
      sidebarCard,
      hostsCard,
      AccountBar(t, me),
      resetDialog,
      disableDialog,
      removeDialog)
  }

  // Factory-time side effect (module-system contract): inject the themed
  // stylesheet, pre-tagged the way the framework's own bundle preset does
  // (data-plugin + a stable data-plugin-css tag id, deduped by that id) so
  // HMR re-materialization reuses the tag instead of stacking duplicates.
  if (typeof document !== 'undefined') {
    var styleTagId = 'dsh-plugin-login/settings-panel.css'
    if (document.querySelector('style[data-plugin-css=' + JSON.stringify(styleTagId) + ']') === null) {
      var styleEl = document.createElement('style')
      styleEl.dataset.plugin = 'dsh-plugin-login'
      styleEl.dataset.pluginCss = styleTagId
      styleEl.textContent = CSS
      document.head.append(styleEl)
    }
  }

  // ---- the wrapper plugin ----
  // Option A (DSH ≥ 0.1.5-alpha.1): this fiber does NOT provide `connection`
  // (the native connection row owns /api), so it declares no hard dependency —
  // the settings section is registered in a dependency fiber once `slots` +
  // `locale` exist, so this plugin's activation never stalls on services that
  // transitively wait on connection.
  return {
    name: 'dsh-login',
    inject: [],
    apply: function (ctx) {
      // Dictionaries + the settings section, registered in a dependency
      // fiber that starts once slots and locale are available.
      ctx.inject(['slots', 'locale'], function (sub) {
        sub.effect(function () {
          return sub.locale.register(NS, { zh: zh, en: en })
        }, 'dsh-login: settings-panel dictionaries')
        var t = sub.locale.bind(NS)

        // Identity probe: admins get the 用户管理 settings section (always
        // present — the recovery path for the main-sidebar toggle) and, when
        // the 侧边栏显示 flag is on, a MAIN-page sidebar entry that opens
        // 用户管理 as a full panel. Ordinary users get 账户 only.
        void fetchMe().then(function (me) {
          if (me === undefined) return
          var isAdmin = me.isAdmin === true
          var panelProps = function (layout) {
            // `ctx` carries the app client services (notably uiWorkspace) into
            // the panel so a session row can open its workspace session.
            return { t: t, me: me, layout: layout, ctx: sub, onSidebarVisible: setVisible }
          }
          // Main-sidebar entry state machine: the icon + main seat
          // (de)register live as the switch flips, no reload needed.
          var visible = me.usersSidebarVisible !== false
          var regFilter = undefined
          var regChip = undefined
          var regFilterMain = undefined
          var regIcon = undefined
          var regMain = undefined
          var setVisible = function (next) {
            if (visible === next) return
            visible = next
            applySidebar()
          }
          var applySidebar = function () {
            if (visible && regIcon === undefined) {
              regFilter = sub.slots.register({
                name: 'sidebar.panellist',
                id: FILTER_PANEL_ID,
                order: 21,
                label: function () { return t('filter.nav') },
                locale: NS,
              }, function (slotProps) { return h(FilterGlyph, Object.assign({}, slotProps, { t: t })) })
              try {
                regChip = sub.slots.register({
                  name: 'sidebar.panellist.trailing',
                  id: FILTER_PANEL_ID,
                  locale: NS,
                }, function (slotProps) { return h(FilterChip, Object.assign({}, slotProps, { t: t })) })
              } catch { regChip = undefined }
              regIcon = sub.slots.register({
                name: 'sidebar.panellist',
                id: PANEL_ID,
                order: 20,
                label: function () { return t('users.nav') },
                locale: NS,
              }, UsersPanelIcon)
            }
            if (!visible && regIcon !== undefined) { regIcon(); regIcon = undefined }
            if (!visible && regFilter !== undefined) { regFilter(); regFilter = undefined }
            if (!visible && regChip !== undefined) { regChip(); regChip = undefined }
            if (!visible && regFilterMain !== undefined) { regFilterMain(); regFilterMain = undefined }
            if (visible && regMain === undefined) {
              regMain = sub.slots.register({ name: 'main', key: PANEL_ID, locale: NS }, function () {
                return h(UsersPanel, panelProps('main'))
              })
              regFilterMain = sub.slots.register({ name: 'main', key: FILTER_PANEL_ID, locale: NS }, function () {
                return h(FilterPanel, panelProps('main'))
              })
            }
            if (!visible && regMain !== undefined) { regMain(); regMain = undefined }
          }
          // Settings panel section: fixed single entry (admin → 用户管理,
          // ordinary → 账户); the settings sidebar itself is not togglable.
          sub.slots.inject('settings.section', function () {
            return sub.slots.register({
              name: 'settings.section',
              id: isAdmin ? 'users' : 'account',
              order: 25,
              label: function () { return t(isAdmin ? 'users.nav' : 'account.nav') },
              locale: NS,
            }, function () { return h(isAdmin ? UsersPanel : AccountPanel, panelProps('settings')) })
          })
          {
            // Every account gets the name-only dialog: the directory browser is
            // shadowed at a lower priority (lowest renders). Admins keep the
            // same simple flow — nobody browses the host filesystem here.
            for (var holeIndex = 0; holeIndex < FLOW_HOLES.length; holeIndex += 1) {
              try {
                var hole = FLOW_HOLES[holeIndex]
                sub.slots.inject(hole, function (slotName) {
                  return function () {
                    return sub.slots.register({ name: slotName, locale: NS, priority: -1 }, function (ownerProps) {
                      return h(NamedFolderFlow, Object.assign({}, ownerProps, { t: t }))
                    })
                  }
                }(hole))
              } catch (ignored) { /* the native browser keeps the hole */ }
            }
          }
          if (!isAdmin) return
          applySidebar()
          return function () {
            if (regIcon !== undefined) { regIcon(); regIcon = undefined }
            if (regFilter !== undefined) { regFilter(); regFilter = undefined }
            if (regFilterMain !== undefined) { regFilterMain(); regFilterMain = undefined }
            if (regMain !== undefined) { regMain(); regMain = undefined }
          }
        })
      })
    },
  }
}
)(require); } });
