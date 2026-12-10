# 行舟桌面端

桌面端采用 Electron、React 和 TypeScript。左栏切换项目和任务，中栏发送指令或停止任务，右栏查看引擎产生的统一 diff、检查结果和事件。看板汇总当前模式下的所有项目，点击任务可回到对应项目的对话。「文件」视图直接浏览、编辑和保存已绑定项目里的文件。绑定的项目列表会落盘，重启后自动恢复；真实任务的记录和结果可在重启后查看。

## 构建和启动

在有图形桌面会话的机器上，从仓库根目录执行以下命令。验收环境使用 Node.js 26.14.0、npm 11.21.3 和 Electron 45.5.0。

```sh
npm ci --registry=https://registry.npmjs.org
npm run build --workspace @xingzhou/protocol
npm run build --workspace @xingzhou/engine
npm run build --workspace @xingzhou/desktop
npm start --workspace @xingzhou/desktop
```

桌面端的 `build` 先做 TypeScript 检查，再生成 `apps/desktop/dist/`。`npm ci` 只装 electron 的 npm 包，不装二进制：electron 45.5.0 没有 postinstall，二进制由该包在第一次被加载时按需下载。`start` 和三个 `test:e2e*` 脚本会先运行 `install-electron`（`scripts/install-electron.mjs`，已安装时直接退出），所以 `npm ci` 之后可以直接启动和测试；需要单独补装时运行 `npm run install-electron --workspace @xingzhou/desktop`。安装需要能访问 GitHub 或本机的 Electron 缓存（`~/Library/Caches/electron`）。

## 本地打包 macOS 应用

在 Apple 芯片 Mac 上生成可双击启动的 `行舟.app`（bundle 名、可执行文件名与 Finder 显示名都是「行舟」），不需要 Developer ID 签名、公证或发布，但会做本机 adhoc 重签：

```sh
npm run package:mac --workspace @xingzhou/desktop
npm run test:packaged --workspace @xingzhou/desktop   # 可选：隐藏窗口冒烟测试
```

- `package:mac` 先做类型检查和构建，再用 `@electron/packager`（固定版本，见 `package.json`）和已固定的 Electron 45.5.0 打包。输出在 `apps/desktop/release/行舟-darwin-arm64/行舟.app`（约 253 MB，该目录不进版本库）。显示名只由打包脚本传给 `@electron/packager` 的 `name` 选项决定；应用包内 `package.json` 的 `name` 仍是 `@xingzhou/desktop`，且不写 `productName`。
- 只打包 `package.json` 和 `dist/`（`main.cjs`、`preload.cjs`、`index.html`、`renderer.js`、`renderer.css`）。引擎、协议和 React 都在这几个文件里；`node_modules`、测试夹具和源码不进应用包。
- 任一步失败（非 macOS、Electron 版本和锁定版本不一致、构建产物缺失或依赖未打包的模块、产物结构或架构不符）都会报错并以非零退出，同时清掉输出目录，不会留下半成品。
- 打包产物为本机 adhoc 签名（`Signature=adhoc`，无 TeamIdentifier），未公证；只适合本机使用，换一台机器需要在系统设置里手动允许打开，没有自动更新。重新打包会覆盖同名输出。

冒烟测试会用临时用户目录启动 `行舟.app`，经调试端口调用渲染层的 `window.desktopTasks.getSettings()` 确认主进程已启动并响应 IPC，再向窗口服务器确认没有上屏窗口。没有模型配置时不会连接模型服务。打包产物的用户数据目录与 `npm start` 一致，都是 `~/Library/Application Support/@xingzhou/desktop`（Electron 按应用包内 `package.json` 的 `name` 决定该目录，与 bundle 的显示名「行舟」无关）；冒烟测试用 `CFFIXED_USER_HOME` 把用户数据指到临时目录，并直接断言临时目录里写出的 `projects.json` / `tasks.sqlite`；不断言真实目录，那里的变化来自本机其它进程，与打包产物无关。

## 真实执行

双击打开「行舟.app」，点左栏底部的「模型连接」。填写 OpenAI 兼容服务的模型名称、Base URL 和 API Key，再点「保存」。Base URL 留空时使用 `https://api.openai.com/v1`。地址接受 HTTP(S)，请为远程服务使用 HTTPS。保存时校验字段和本机加密写入，发送真实任务时才连接服务。服务拒绝请求时，任务会显示 HTTP 状态码，引导你检查连接设置。

「模型连接」显示当前配置来源和密钥是否存在。修改应用内配置时，API Key 留空可保留已保存且可用的密钥。点「清除配置」并确认后，新真实任务会暂停，仍可从左上角「行舟」菜单切换到「演示模式」。真实任务在提交时固定连接配置，排队和运行中的任务都沿用提交时的模型、地址与密钥。

### 配置优先级与存储

- 首次启动且没有 `userData/model-settings.json` 时，桌面端兼容启动进程中的 `XINGZHOU_MODEL_NAME`、`XINGZHOU_MODEL_BASE_URL` 和 `XINGZHOU_MODEL_API_KEY`。环境配置只在本次进程内生效。环境变量中的 Base URL 也可省略。
- 一旦应用内保存或清除，应用内配置就以整套为准，重启后继续生效。清除会写入空配置，旧环境变量不会重新启用真实任务。配置文件损坏、无法读取或密钥无法解密时，应用会暂停启动新真实任务，并提示重新保存或清除。需要恢复环境变量模式时，退出应用并移走该文件后再启动。
- 主进程把模型名称、Base URL 和经 Electron 异步 `safeStorage` 加密的 API Key 存到 `userData/model-settings.json`，先写同目录的临时文件，再原子替换。界面只能提交密钥和读取密钥有无。密钥不会写入项目设置或任务数据库。保存失败会显示错误，并保留原配置。
- macOS 使用系统钥匙串。首次访问或更换 adhoc 签名的应用构建后，系统可能要求重新授权。Windows 使用当前用户的 DPAPI，同一用户下的其他应用也可能调用它。加密数据依赖本机和当前系统用户。Electron 的 Linux 异步接口可能回退到没有系统密钥库的后端，因此应用内加密保存仅在 macOS 和 Windows 开放。系统加密不可用时会明确报错。 [Electron safeStorage 文档](https://www.electronjs.org/docs/latest/api/safe-storage)

### 项目与任务

- 点击「选择项目目录」登记实际目录，之后可在左栏切换。任务会直接修改所选目录里的文件，新任务始终归属到当前选中的项目。
- 绑定关系保存在 Electron `userData/projects.json`（`{"version":1,"projects":[目录…]}`，原子替换写入），下次启动自动恢复；已失效、已不是目录或保留给演示的条目会被跳过，文件损坏时桌面照常启动并以空列表开始。「解绑当前项目」只把目录从左栏移除，不删除磁盘上的任何文件；该项目还有任务在执行时不允许解绑。
- 真实任务默认同时运行三个。可用正整数环境变量 `XINGZHOU_DESKTOP_CONCURRENCY` 调整，重启后生效。父目录和子目录可以分别绑定。同一个规范化目录（包括符号链接别名）和父子目录的任务按入队顺序互斥执行，互不包含的目录可并行。停止排队任务会移出队列，运行中的任务要等引擎结算才释放目录。
- 可选环境变量 `XINGZHOU_DESKTOP_CHECK_JS` 指定每个真实项目中的一个相对 `.js`、`.cjs` 或 `.mjs` 文件。引擎在任务收尾时运行固定的 `node --check`，需要启动环境的 `PATH` 中有 Node.js。检查只解析语法，失败会反映在任务状态和「检查」标签页。不设置时，标签页显示没有运行检查。自定义命令列表时需保留 `node` 才能运行这项检查。
- 真实任务暂不支持中途答复。可在新任务中补充指令。
- 真实任务结束后，在「结果」点「撤销改动」可查看反向 diff。预览只读，没有可撤销内容时会说明原因。有冲突时会显示路径和原因，确认按钮不可用。确认时引擎会重新核验并保护后续手改；如果执行中只有部分文件恢复，界面会提示撤销未全部完成，并刷新改动和冲突。有持久备份的真实任务在历史保留期内可以跨重启预览和撤销。旧版任务仍可查看历史 diff，尝试撤销时会提示缺少持久备份。
- 同目录或父子目录已有运行中或排队中的任务时，不能确认执行任务撤销。撤销期间，重叠目录的新任务会排队，撤销结束后继续调度。解绑、目录失效或被替换后，旧任务无法撤销该目录里的文件。

### 任务历史

- 真实任务记录存放在 Electron `userData/tasks.sqlite`。主进程使用内置 `node:sqlite`，数据库版本为 1，启用 WAL、2 秒的锁等待和 `synchronous=FULL`。同一个 `userData` 只允许一个桌面实例打开任务库。
- 状态、事件和检查摘要同步提交。收尾事务同时写入终态、结束事件和 diff；已经提交的事件没有应用层批量缓冲。强制退出时，尚未提交的事务会回滚，项目文件已发生的改动可能保留。重启时，仍在排队、运行或等待答复的任务会显示「中断」和结束说明，桌面不会自动重跑。
- 默认保留最近创建的 100 条已结算任务。每个任务保留最新 500 条事件，裁剪后继续使用原有绝对序号。活动任务保留任务记录，事件仍受单任务窗口限制；正在撤销的记录保留到操作结束。检查摘要和 diff 在任务保留期间可查看。可用正整数环境变量 `XINGZHOU_DESKTOP_TASK_HISTORY_LIMIT` 和 `XINGZHOU_DESKTOP_TASK_EVENT_LIMIT` 调整，重启时同步裁剪旧记录和事件行。
- 新版真实任务将受管文件工具的改前内容及清单保存在 `userData/task-journals/<任务 ID>/`。SQLite 保存任务关联和目录身份。清单使用独立的本机校验密钥验证完整性。恢复还会核验原项目目录身份、文件改后指纹和改前备份。中断时无法确认的写入会阻断同一文件更早的回退。命令自行改写的文件和手动文件保存有各自的处理方式。
- 历史裁剪会先提交 SQLite 删除事务，再回收该条记录拥有的备份目录。活动任务和正在撤销的任务继续保留。清理失败、崩溃留下的孤立目录及旧版备份会保留现场，启动时不会扫描并删除它们。
- 数据库打不开、损坏或版本不受支持时，桌面会显示错误，停止真实任务的读取和启动，并保留原数据库文件供排查。

### 本地命令

模型可以用 `run_command` 在已绑定的项目根目录或项目内的子目录运行开发检查。默认授权 `node`、`npm`、`git`、`tsc`。要替换整份列表，从启动桌面端的终端设置以下环境变量并重启。取消设置后恢复默认列表。

```sh
export XINGZHOU_DESKTOP_ALLOWED_COMMANDS=node,npm,git,tsc,pwd
npm start --workspace @xingzhou/desktop
```

列表以英文逗号分隔，填可执行文件名（字母或数字开头，可含 `.`、`_`、`-`），可在逗号两侧留空格。空列表、空项、文件路径或带参数的写法会暂停真实任务，输入区会提示修正配置后重启。配置由主进程读取，输入区显示生效的授权列表。命令需要能从启动环境的 `PATH` 找到，模型工具会忽略其中的相对目录和空项。项目内安装的 TypeScript 可通过已存在的 npm 脚本运行，例如 `npm run typecheck`。

工具接收命令名、参数数组和项目内相对工作目录，直接启动进程。默认禁止规则仍拦截 `git push`、`git clean`、`npm publish` 等。桌面要求 Git 子命令紧接在 `git` 之后（支持单独查询版本和帮助），npm 入口限 `test`、`run`、`run-script` 及版本和帮助查询。项目外的工作目录、直接传入的绝对路径及常见的选项内绝对路径会被拒绝。

「日志」显示命令的退出码、有限的标准输出和错误输出，以及拒绝、超时或取消原因。默认每条命令最多运行 20 秒，模型可请求更短的超时。macOS 和 Linux 会终止同一进程组，Windows 只终止直接子进程。命令以当前用户权限运行，项目脚本可以启动其他程序和访问当前用户可访问的资源。请仅绑定信任的项目，使用信任的 `PATH` 和命令。模型密钥保留在主进程的适配器中。

## 项目文件

「文件」视图只对已绑定的真实项目开放，演示模式不读写真实文件。

1. 左栏切到「文件」，左侧是项目目录树（跳过 `.git`、`node_modules`、`.xingzhou`、`coverage`，目录软链不列出），可以逐级进入和用面包屑回到上级。
2. 点文件名在右侧打开编辑，支持 `Cmd/Ctrl+S`。有未保存修改时切换文件或目录会先提示「放弃修改 / 继续编辑」。
3. 点「保存」先弹出改动预览（统一 diff 和将写入的字节数），确认后才写盘。预览和保存都会比对打开时的内容指纹：文件在打开之后被别的程序改过或已被删除时拒绝保存，并提供「重新载入」。
4. 文件编辑区顶部显示当前项目最近一条仍在保留期内的保存。重启桌面端后，即使还没打开文件，也可以点「撤销上次保存」查看只读反向 diff，再确认写入。撤销当前编辑文件前会确认如何处理未保存草稿，其他文件的草稿会留在编辑器里。

确认手动保存或撤销保存时，桌面端与真实任务共用项目目录占用。同一目录或父子目录已有运行中的操作或排队任务时，提示稍后重试，编辑草稿仍可继续使用。手动写入获准后，重叠目录的新任务等到写入结算才会启动。兄弟目录仍可并行，浏览和预览仍可随时使用。

文件读写在主进程里经引擎的 `Workspace` 做越界校验。超过 2 MB 或不是合法 UTF-8 的文件不能打开。手动保存和撤销拒绝经过符号链接的文件路径。确认撤销时重新核验项目绑定、规范化项目目录的设备与 inode、文件所属目录和文件版本、磁盘文件的改后内容指纹，以及改前备份和清单。项目被解绑或换目录、文件被删除或改过、备份损坏时会保留当前内容并提示冲突或不可用。外部程序不参与行舟的调度锁，在最后一次核验与原子替换之间仍可能改动路径或文件。

每次手动保存先把改前内容、可核验清单和索引落盘，再写项目文件。索引在 `userData/manual-saves.json`，备份在 `userData/manual-saves/<saveId>/`。清单和索引使用独立的本机校验密钥，不读取模型配置。备份保存的是文件的原始文本，可能包含文件本身已有的敏感内容。保存或撤销中断且未定案时，即使当前字节恰好一致，也会显示冲突。重复撤销已完成的同一个保存 ID 不会再次写入。旧版临时目录中的记录没有持久索引，无法跨重启恢复。

所有项目合计最多保留 20 条手动保存索引。撤销成功或历史裁剪后，只回收经清单验证且只含应用自有文件的备份目录。未定案记录的备份、含未知文件的目录和无索引的孤立目录保留在磁盘上。

## 演示模式窗口回归

1. 切换到「演示模式」，打开「行舟演示」。示例任务「为任务队列添加位置反馈」已完成。点击右栏中的两个文件分别查看模拟 diff，切换「检查」和「日志」。
2. 打开示例任务的「撤销预览」。预览显示反向 diff、冲突文件和原因，「确认撤销」不可用。
3. 在中栏输入指令并点击「发送任务」。观察「排队中 → 运行中 → 等待答复」。等待期间可看文件差异，发送「继续检查」后，任务会回到「运行中」再进入「已完成」。此任务的撤销预览可确认，确认后文件差异清空。
4. 再发一条任务。运行时切换到列表中的其他任务，再切回并点击「停止任务」，确认显示「已停止」。等待答复或排队时也可停止。连续发送四条任务可观察三个执行席位占满后的排队，等待答复仍占用席位。
5. 切换到「航线工具」，确认项目任务隔离，然后切回「行舟演示」。

## 进程与接口

- `src/main/` 创建隔离窗口、校验 IPC 来源、持有真实引擎和模拟适配器，并负责真实任务调度。
- `src/preload/` 通过 `contextBridge` 暴露固定操作，renderer 用 `window.desktopTasks` 按 `afterSeq` 读取新增事件。
- `src/renderer/` 使用共享协议类型显示状态、文件和检查结果。演示任务标有「模拟结果」，保留原来的回复和撤销预览行为。

## 自动验收

UI 回归默认在隐藏窗口里跑，不会在桌面弹窗：Electron 仍创建真实的 `BrowserWindow`，走完整的 main → preload → renderer 链路，只是 `show: false` 并隐藏 Dock 图标（`src/main/index.ts`）。

```sh
npm run check:no-ui                                   # 类型检查、构建、纯 Node 测试，不启动 Electron
node --test apps/desktop/test/project-files-*.test.mjs apps/desktop/test/task-store.test.mjs
npm run test:e2e --workspace @xingzhou/desktop          # 隐藏窗口
npm run test:e2e:persistence --workspace @xingzhou/desktop
npm run test:e2e:file-draft --workspace @xingzhou/desktop
```

用例名结尾会标出 `[hidden window]` 或 `[visible window]`，方便确认当前模式。确需人工观察界面时才用 `XINGZHOU_VISIBLE_UI=1 npm run test:e2e --workspace @xingzhou/desktop`，这会真的打开「行舟」窗口，先征得用户同意。隐藏模式下测试夹具会断言窗口 `isVisible() === false`，一旦隐藏失效会立即关窗并报错。测试启动 Electron 前通过 `CFFIXED_USER_HOME` 把 macOS 用户目录指向临时目录。

模型连接回归用隐藏窗口、临时 userData、测试加密实现与本机 SSE 服务，覆盖保存、端点切换、重启、清除、无效输入、加密不可用，以及日志和数据库中的密钥脱敏。夹具不会访问系统密钥库。

Electron 测试启动实际 main、隔离 preload 与 renderer，用本机 SSE 服务和临时项目验证真实修改、diff、检查、父子目录双向排队、同前缀兄弟目录并行、停止、失败和看板返回。真实任务撤销覆盖只读预览、确认恢复、保留预览后的手改、重复撤销、与同目录及父子目录任务互斥，以及拒绝访问失效或已解绑的目录。文件视图覆盖编辑、保存预览、撤销和冲突保护。目录选择器由测试夹具提供选定路径，并验证绑定的持久化、解绑和越界拒绝。演示场景验证未配置模型时仍可打开撤销预览。命令场景覆盖默认与自定义授权、无效配置、直接传递参数、危险调用被拒绝、日志截断，以及超时和取消。引擎回归另验证同进程组的后代清理。
