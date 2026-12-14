# Three-tier session visibility: owner / admin / user

Status: implemented at the seams (`src/policy/visibility.ts`,
`src/state/roles.ts`, the `/api` bridge wall, the dispatch-seam guard, and
`GET /api/auth/admin/user-sessions`).

Until this change `isAdmin` was a bypass: every admin saw every session, so two
admins shared one view and could address each other's sessions by id. The
deployment needs a first administrator (`owner`) distinct from ordinary admins,
without changing the stored credential payload.

## Tiers

| Tier | Derived from | Session visibility |
|------|--------------|--------------------|
| `owner` (第一管理员) | the `isAdmin` record with the smallest `createdAt` (ties break on username ascending) | every account's sessions |
| `admin` (普通管理员) | every other `isAdmin` record | its own sessions plus every ordinary user's sessions; it MUST NOT see another admin's or the owner's |
| `user` | every non-admin record | its own sessions only (unchanged) |

## Owner derivation, and what happens on deletion

The owner is **derived from the stored user records**, not persisted. The
credential payload (`${password}_USERS`) keeps its historical fields
(`username`, `hash`, `salt`, `isAdmin`, `createdAt`, optional `lastLoginAt` /
`disabled`); no `role`/`owner` field is added, so an older build still reads the
same store and no migration is needed.

Consequence: **deleting the owner account promotes the next-earliest admin to
owner.** The promotion is effective after the role cache refreshes, which the
plugin triggers in the same request that removes the account
(`src/http/admin-api.ts` → `onAccountsChanged` → `RoleIndex.refresh()`), and
also on the next login or boot. The admin API still refuses to remove the last
admin outright (`cannot remove the last admin`), so a deployment always keeps at
least one administrator, and therefore exactly one owner.

Roles are evaluated fail-closed:

- an account missing from the role snapshot is an ordinary `user` (never
  `admin`/`owner`) until a refresh sees it;
- a session whose `isAdmin` bit is false is never treated as admin/owner, even
  if the snapshot still says it is;
- a failed refresh keeps the previous snapshot; a first failed refresh leaves
  an empty snapshot (everyone is a `user` until it succeeds).

## Enforcement seams

| Surface | Module | Rule |
|---------|--------|------|
| `/api` unary bridge | `src/seam/api-bridge-auth.ts` | owner: record-only observation, no filtering (the historical admin path). Non-owner admin: full method surface (no `USER_ALLOWED` gate), raw routes check `scope.sees(ownership.lookup(sessionId))`, list methods (`session.list`, `session.search`, `workspace.list`) narrow the response to the visible owned set, record methods still attribute to the caller. Ordinary user: unchanged. |
| Remote dispatch / streams | `src/seam/dispatch-guard.ts` | owner: pass. Non-owner admin: skip the wire-surface method-classification denial but still run the guarded-id check against the visible scope (so `session.state {sessionId: <other admin's>}` is denied); its `workspace.follow` stream is narrowed like an ordinary user's, over its visible owners. Ordinary user: unchanged. |
| Management view | `GET /api/auth/admin/user-sessions` | admin-gated live session inventory, grouped by account and narrowed to the caller's visibility scope; `complete:false` when the live session probe fails. |

Peer tags carry the tier resolved at admission (`PeerUser.role`) so follow
filtering and diagnostics can read it, but the enforcing seams consult the live
`RoleIndex` on every call: a promotion (or a stale tag) can never widen access.

Lineage is attributed to the parent's owner everywhere: a subagent/fork created
under alice's session remains alice's even when an admin's wider visible set
produced the closure, because `visibleSessionClosure` records newly discovered
children against the owner of the parent session.

## Compatibility

`visibility` is an optional dependency of both seams. A host that does not wire
it (older tests, a deployment that composes the wall directly) keeps the exact
pre-tier behavior: `isAdmin` bypasses isolation. `src/index.ts` always wires the
`RoleIndex`, so the shipped plugin runs in tiered mode.

## GET 路由上的归属校验

桥墙只拦截 POST 类 RPC，GET/SSE 走上游自己的围栏。唯一例外是**会话日志导出**
（`GET …?sessionId=…`）：它把整段会话流出去，所以桥墙现在按调用者的可见范围
校验该 id——首管理员放行，普通管理员只放行自己与普通用户的会话，普通用户只放行
自己的；不属于任何人的历史会话（早于归属索引）仍然可读，失败即拒绝。

其他 GET（`/api/file`、插件详情文件）不是用 `sessionId` 寻址的，仍留在上游那道
围栏内；如果将来上游给它们加上 `sessionId` 查询参数，这里会自动覆盖。

## 目录选择器（创建/添加工作区）

每个账号的默认工作区固定在 `<workspaceRoot>/<用户名>`（默认 `~/.dsh/workspaces/<用户名>`）。
创建或添加工作区时的目录浏览里，**看不见的账号的工作区目录会被过滤掉**：普通用户只看到
自己的，非首管理员还多看到普通用户的，首管理员不过滤。

这是**界面层**的收敛，不是文件系统边界：同一个 DSH 进程里所有账号共用同一个 OS 用户和
同一个文件系统命名空间，`bash` 仍然能 `ls`/`cat` 别人的目录（DSH 的沙箱限制的是写，
读是放行的）。要真正做到"看不到"，必须让每个用户跑在自己的进程/容器里——`dsh-container`
的多实例正是为此准备的（同一实例内的用户共享容器，这一点它自己的 README 也写明了）。
