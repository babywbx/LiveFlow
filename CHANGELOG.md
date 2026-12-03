# 变更日志

本文件记录 LiveFlow 的显著变更，格式参考 Keep a Changelog，版本号遵循语义化版本。

从 `v2.0.0` 起，公共接口与 `CONTRACT_VERSION` 同步遵循语义化主版本规则。

## [2.6.1] - 2026-12-02

### 修复

- `stack` 排布带 `{ remeasure: true }` 调整尺寸时，引擎改为先把新视口交给渲染器再测量，测得的
  是按新宽度折行后的尺寸。此前沿用上一次的宽度测量，视口变窄后行与行重叠，先变窄再变宽后行间
  出现空隙。
- DOM 渲染器收到带 `width` 的位置更新时，可见的行改用当前视口宽度折行。此前已挂载的行一直保留
  挂载时的宽度上限，视口变宽后仍按窄宽度折行，变窄后超出列表右边缘。

### 文档

- 《重新测量》与 DOM 渲染器《列表排布》说明测量与折行使用新的视口宽度，入口体积表按实测更新为
  合并 20,468 字节。

## [2.6.0] - 2026-12-02

### 新增

- 弹幕引擎的 `push()` 新增第二个参数 `{ elapsedMs }`，用于补位：宿主声明这条消息在它那边已经
  展示了多久，引擎把它直接放在本该到达的位置，不再从右边缘重新进场。适合页面切回前台、重建
  引擎后补回错过的消息。
  - 实际已用时间是 `elapsedMs` 加上消息在等待队列里度过的时间，不含暂停时间。已用时间达到
    展示时长的消息按 `expired` 丢弃。
  - 滚动消息按当前位置寻找轨道，与同轨道每条可见消息保持 `laneGap`，并对处在保护区里的后车
    执行 `scrollOverlapStartRatio` 的追尾保护。放不下时立即按 `no-lane` 丢弃，不等待轨道
    空出。顶部与底部消息只缩短剩余展示时间。
  - `stack` 排布忽略这个参数。`elapsedMs` 不是不小于 `0` 的数字时抛
    `InvalidDanmakuMessageError`，`field` 为 `elapsedMs`。
- `resize()` 新增第三个参数 `{ remeasure: true }`，在字号、字体或样式变化后重新测量全部可见
  消息并按新尺寸排布。
  - 渲染器每次只返回一部分测量结果时，引擎继续请求剩余消息，直到全部测完。没有返回尺寸的
    消息保留原尺寸。
  - 滚动消息保持左边缘不动；按新高度重算占用的轨道数，放不下的按 `no-lane` 卸载；保护区里
    后车与前车间距不足时前车向左让位；其余变大后与同轨道消息重叠的，较晚进入的那条按
    `no-lane` 卸载。
  - `stack` 排布按新高度和当前 `stackGap` 重新排列。
  - 测量抛错时引擎进入失败状态，抛出 `phase` 为 `measure` 的 `DanmakuRendererError`。
- 渲染位置新增可选的 `width`，只出现在重新测量的那一次 `render()` 中。DOM 渲染器据此更新
  记录的宽度，减少动态效果时按新宽度居中。

### 变更

- 可见消息按开始时间排序，补位消息排在比它晚开始的消息之前。`resize()` 的追尾检查遇到横向
  先后与开始先后相反的一对消息时跳过，不会把前车挪到后车后面。

### 性能

- 测量结果的校验抽成共用函数，轨道间距计算合并为一个函数，指标快照直接展开计数器。新增两项
  能力后，弹幕入口仍在 7 KiB 预算内。

### 文档

- 弹幕调度参考新增《补位》与《重新测量》两节，DOM 渲染器参考说明位置更新里的 `width`，中英文
  README 同步说明新参数。
- 入口体积表按实测更新，弹幕入口 7,155 字节，四个核心子路径合并 20,469 字节。

## [2.5.0] - 2026-11-19

### 新增

- DOM 弹幕渲染器新增 `textRenderer` 选项，可以接管消息正文的写入。正文先按 `maxTextLength`
  截断再交给它，测量和挂载走同一个函数。`render()` 抛错时渲染器抛出 `phase` 为 `text-render`
  的 `DanmakuRendererError`。不传时仍以纯文本写入。
- 新增按需加载的子路径 `@babywbx/liveflow/danmaku/inline-images`。`createInlineImageRenderer()`
  按调用方给的匹配规则和图片来源，把弹幕正文里的表情码、贴纸、动图或 emoji 换成图片，
  LiveFlow 不内置任何平台的表情名单。
  - 图片按字号缩放，宽高由样式写死，加载前就能测出最终宽度，滚动碰撞和列表折行都把图片算进去。
    加载失败的图片隐藏但保留空位。
  - `trim` 声明图片左右透明边占宽度的比例，配合 `--liveflow-danmaku-image-gap`，每张图可见
    内容到两侧的距离一致。
  - 图片在排版里只占 1em，比行高大也不会撑高行，中心落在基线上 0.35em。
  - 减少动态效果时改用 `stillSrc`。地址只接受 HTTP、HTTPS 与 Blob URL。单条消息默认最多
    16 张图（`maxImagesPerMessage`）。
  - 导出 `EMOJI_PATTERN`，肤色、零宽连接的组合、国旗和数字键帽都按完整序列匹配。
  - 这个子路径单独计算体积（预算 2 KiB），不计入四个核心子路径的合并体积。

### 修复

- 播放器 adapter 改为在候选源激活之后检查就绪状态。此前自动播放被拒时，已经预缓冲的候选源
  可能漏掉就绪信号，导致不必要地重新打开源。同步发出的信号与销毁流程保持不变。

### 性能

- 弹幕引擎在同一帧内复用被占用轨道的判断，等待消息按顺序插入，限速窗口一次裁剪，元数据的
  UTF-8 字节数直接按字符计算，不再逐个编码字符串。
- DOM 渲染器跳过位置未变的样式写入和空片段。
- 实时事件引擎按投递顺序让已展示的去重键过期，等待事件按顺序插入，共享预算只在获得名额的
  实例变化时重新分配。
- 事件横幅拟合文字时不再复制字素数组，控件显隐把指针活动合并到一个隐藏定时器，连续性控制器
  精简了定时器与播放状态转换，只由帧驱动的引擎改用不带定时器记录的时钟。

### 文档

- 新增《行内图片参考》，DOM 弹幕渲染器参考补充自定义正文渲染，中英文 README 同步说明新子路径。
- 入口体积表按实测更新，四个核心子路径合并 20,197 字节。

### CI

- 消费方安装检查直接运行原生 pnpm 可执行文件，不再把它当成 JavaScript 交给 Node，离线安装
  检查恢复可用。

## [2.4.0] - 2026-11-13

### 新增

- 弹幕新增列表排布 `layout: 'stack'`。渲染容器本身就是列表区域，消息逐行堆叠，新消息从末尾
  进入，旧消息被顶出区域后卸载。等待队列、去重、限速与过期规则不变。引擎与渲染器的 `layout`
  必须一致，容器由宿主放到画面的任意一角。
- 弹幕策略新增 `stackAnchor`（列表贴靠的角，默认 `'bottom-left'`）、`stackGap`（行距，默认
  `4` px）与 `stackGlideMs`（让位动画时长，默认 `300`）。
- 发送者新增可选的 `color` 与 `avatarKey`。DOM 渲染器用前者给昵称着色，用后者经
  `assetResolver` 取头像。
- 渲染位置新增 `restY`，表示一行停稳后的纵坐标。减少动态效果时渲染器直接使用它。

### 文档

- 新增《在画面角落显示列表式弹幕》，弹幕参考、DOM 渲染器参考与中英文 README 同步说明上述
  选项。

## [2.3.0] - 2026-11-13

### 新增

- 连续性策略的 `catchupRate` 可以设为 `1`，用来关闭柔性追帧。播放始终保持 `1.0x`，不会
  出现提速带来的听感变化。尾距超过 `hardResyncThresholdSeconds` 时照常发出 `latency`
  恢复请求。默认值 `1.04` 与既有行为不变，小于 `1` 的取值仍会抛出
  `InvalidContinuityPolicyError`。

## [2.2.1] - 2026-11-11

### 修复

- `warming` 阶段播放被自动播放策略拒绝（`autoplay-blocked`），且本代候选源尚未发出 `ready`
  时，不再取消 `sourceWarmupTimeoutMs` 超时。此前源本身已失效时，控制器会一直挂起等待手势，
  `resume()` 只能重试同一个坏源；现在超时后清除挂起、丢弃候选源，并以 `source-timeout` 请求
  恢复。候选源发出 `ready` 或 `resume()` 成功时照旧取消超时。

### 文档

- 连续性参考与《处理被浏览器拒绝的播放》补充上述例外，并说明 iOS 上让隐藏控件显示的点按
  可能只派发 `touchend`、不派发 `click`，宿主应在 `touchend` 里同样调用 `resume()`。

## [2.2.0] - 2026-11-06

### 新增

- 弹幕策略新增 `scrollLaneSelection`。设为 `freest` 时，滚动消息在可用轨道中选择余量最大的
  一条，空轨道优先；消息稀疏时会均匀分布到整个区域，不再集中在上方几条轨道、在下方留出
  成块空白。默认 `first-fit` 保持既有的从上到下选轨行为。

## [2.1.1] - 2026-11-02

### 修复

- 控制器已记录故障并安排恢复（`degraded`）时，清理故障候选源打断 `play()` 产生的 `AbortError`
  不再把状态改成 `suspended`。此前恢复受冷却推迟时，源超时丢弃候选源会让瓦片永久停在挂起，
  恢复请求失效；现在只有 `warming` 与 `playing` 会进入挂起。

### CI

- 开发与测试工具（`oxfmt`、`vitest`、示例工程 `vite`）升级到已修补安全公告的版本，依赖审计
  恢复通过。发布产物与运行时依赖不变。

## [2.1.0] - 2026-08-27

### 新增

- 弹幕策略新增可选 `scrollDurationMs` 与 `scrollDurationJitterMs`。设置后，滚动消息按统一通过
  时长和稳定的逐条扰动计算各自速度；未设置时继续使用 `scrollPixelsPerSecond`。
- 弹幕策略新增 `scrollOverlapStartRatio`。调用方可以限定更快的同轨消息在通过视口指定比例后
  才允许追近前条；默认 `0` 保持既有入场间距行为。

### 修复

- 固定通过时长的滚动弹幕在视口尺寸变化时保留行程进度，避免放大后旧消息聚集在原小视口内、
  新消息从新右边界进入而形成空白带；缩小时会推进违约的前条，继续保护配置的防重叠区间。
- 已测量但暂时没有轨道的消息不再阻塞后方可显示消息，renderer 省略的测量结果也会在后续帧重试。
- DOM renderer 截断超长正文时保留完整字素簇，不再拆断 Emoji 代理对、变体选择符或 ZWJ 序列。

## [2.0.0] - 2026-08-09

### 破坏性变化

- `CONTRACT_VERSION` 从 `1` 升为 `2`。`v1.1.0` 至 `v1.4.0` 已发生的 TypeScript 契约变化
  现正式按主版本发布：`ContinuityState` 新增 `suspended`，`ContinuitySnapshot` 新增必填
  `healthySince` 与 `suspension`，`ContinuityController` 新增 `resume()` 与
  `cancelRecovery()`，`ContinuityPolicy` 新增必填的 `maxPlausibleLiveEdgeSeconds`、
  `maxGapJumpSeconds`、`stallNudgeSeconds` 与 `maxStallSeeksPerSource`。穷举状态、构造快照或
  自行实现这些 interface 的消费方需要随之更新。
- 删除从未参与运行时决策的 `ContinuityPolicy.reopenGraceMs`。完整 policy 对象应删除该字段；
  平台离线判断仍由调用方拥有，控制器不会根据等待时长推断主播状态。
- `DanmakuMessage.metadata` 不再接受任意 record，改为递归的 `DanmakuMetadata.entries` 元组
  列表。调用方应在消息投影边界构造有界 entries，而不是把上游对象直接交给引擎。

### 安全

- 弹幕先执行接收速率门禁，再读取上游 metadata 与 identity；超速输入不会触碰 metadata
  getter。显式 entries 与数组的长度可在读取子项前先验检查，避免全量枚举调用方的任意对象。
- 事件横幅在空白归一化前拒绝超长原始文本，超限输入不会进入文本测量或 DOM 挂载。
- 播放错误分类只读取受限的错误名或固定 adapter 错误码；恶意 `name` getter 抛错时统一记为
  `unknown`，错误与诊断仍不传播媒体 URL、上游 message 或 `cause`。
- 弹幕、实时事件与横幅内容的 hostile getter 只会产生稳定的类型化输入错误，不再让调用方抛出的
  原始 message 穿过公开信任边界。

### 连续性

- 浏览器挂起只接受 `AbortError`、`NotAllowedError` 及对应固定 adapter 错误码。其他续播失败
  以类型化、脱敏的 `SourceTransitionError` 结束，不再被静默当作仍然挂起。
- 上述归类按结构读取错误，不再依赖 `instanceof`。跨 realm（例如 iframe 内的媒体元素）或跨包
  入口点抵达的播放拒绝同样能匹配 allowlist 名称与固定 adapter 错误码，不会被误判成需要换源
  的致命失败。
- `pageActivity` 订阅后立即复核当前可见性，补上订阅建立期间错过 `visibilitychange` 的竞态；
  旧 generation 的异步续播完成也不会再清除新一代 suspension。
- adapter 的 `play()` Promise resolve 不再提前建立 `playing` 与 `healthySince`，健康状态只由
  当前 generation 的首帧确认。
- 挂起状态接受当前 generation 的 `playing` 事件并转入 `playing`。缓冲充足的视频在页面重新
  可见后直接恢复播放时只发 `playing`（`readyState` 未下降，不会再有 `canplay`），控制器不会
  再永久停留在 `suspended`，调用方的挂起提示也不会盖在正在播放的画面上。
- 挂起重试的 `play()` 成功后直接转入 `playing`，不再等待后续媒体事件。挂起发生在换源提交
  之后时，候选源恢复播放的 `playing` 只用于 adapter 内部的首帧判定、不会上抛，隐藏候选的
  首帧回调又可能迟迟不触发，控制器同样不会再永久停留在 `suspended`。
- 硬尾距恢复与卡顿恢复统一先尝试 `seek`，失败或次数耗尽后才请求换源；事件驱动的 seek
  同样校验全部播放指标，`strandedGapSeconds` 必须有限且非负。

### 生命周期

- media-session adapter、事件横幅、Chrome 可见性、页面可见性来源与 DOM 弹幕 renderer 的
  初始化和销毁改为事务式、分步清理。单步失败不会阻止其余资源释放，未完成步骤保留到重试，
  最终只抛稳定的类型化清理错误。
- 播放器事件订阅失败会回滚已绑定 listener，销毁会重试未释放的会话与迟到候选；DPlayer-like
  包装提供 `off` 时会主动退订，包装型 adapter 也会转发可选 `seek()`。
- 弹幕引擎即使取消 frame 失败，仍会清空内部集合并销毁 renderer；renderer 构造失败会回滚
  media-query listener、probe 与 layer。
- 实时事件卡片、预算授权、renderer、registration 与横幅图片都保留分步清理所有权；任一步骤
  失败不会遗忘其余资源，后续操作或重复 `destroy()` 可以重试。

### 性能与正确性

- 弹幕引擎新增原地 `clear()`：取消帧任务并卸载等待与可见消息，同时保留 renderer、DOM 池与
  短期限速窗口，长时间进入后台后无需销毁重建整套渲染资源。
- 弹幕暂停会冻结等待、过期、去重与限速窗口；暂停期间新入队消息只补偿其实际经历的暂停时长，
  不再因统一叠加完整暂停时长而延迟展示或错误占用后续限速预算。
- 等待轨道的弹幕会复用首次成功测量的尺寸，不再每帧重复触发 renderer 测量；`resize()` 会
  统一失效等待队列的尺寸缓存，避免沿用旧布局。
- 弹幕 resize 改写 `laneHeight` 后会按实测高度重算所有可见项的 `laneSpan`，移除越界或新
  产生冲突的项，避免轨道重叠；暂停期间 resize 仍保持动画时点冻结，并立即交付新位置。
- resize 会按新 viewport 与速度重基滚动项时间轴，保证不同宽度的同轨消息不会在稍后追撞。
- metadata 在递归复制时同步计算 UTF-8 字节预算，并先用字符串长度下界拒绝明显超限输入，
  不再对整块结构执行 `JSON.stringify()` 或编码。
- 原生媒体指标把缓冲段结束位置视为开区间，能准确报告播放头卡在相邻缓冲空洞的距离。

### CI

- 增强发布门禁：验证全部公开子路径的空白消费者打包安装、快速合成 soak、完整依赖审计与
  三浏览器独立测试，继续检查包体预算、无 sourcemap 与提交的 `dist/` 一致性。

## [1.4.0] - 2026-08-07

### 新增

- 连续性新增 `cancelRecovery(generation)`：调用方查完发现这一路不需要换源时撤回本次恢复
  请求，把占用的恢复次数还回去并清掉冷却。此前恢复次数只在替换源产生首帧时清零，一路
  反复自愈的流会在播放完全正常的情况下耗尽 `maxAutomaticRecoveries` 进入 `waiting-reopen`。
- 卡顿先解救、再换源：适配器可选实现 `seek(seconds)` 后，控制器在 `stall` 与 `latency`
  恢复真正发起之前先尝试跳过缓冲空洞或推进播放头。`PlaybackMetrics` 随之新增可选
  `strandedGapSeconds`，策略新增 `maxGapJumpSeconds`、`stallNudgeSeconds` 与
  `maxStallSeeksPerSource`。原生 `<video>` 适配器已实现 `seek` 与空洞上报。
- 策略新增 `maxPlausibleLiveEdgeSeconds`（默认 3600）：超过它的尾距按时间轴损坏处理，
  只归一速率并发出 `implausible-live-edge` 诊断，不再追帧、seek 或换源。容器时间戳
  32 位回绕会让缓冲末端跳到约四百万秒之后，此前这会被当成「落后四十九天」，把恢复预算
  和 seek 次数全部烧光，而画面其实一直是好的。
- 新增诊断码 `stall-seek`、`recovery-cancelled` 与 `implausible-live-edge`。

### 修复

- 预热超时现在无论当前状态如何都会释放该代际的候选源。候选源自己先报错时会把状态从
  `warming` 推到 `degraded`，超时回调因此早退，候选的媒体元素和它的连接会永久滞留。

### 变更

- `DanmakuEngine.resize()` 接受可选的第二个参数改写策略。字号变化导致轨道高度必须跟着变
  时不再需要销毁重建引擎，在途弹幕除放不下的以外都会保留。
- 替换源产生首帧时一并清零恢复冷却计时。成功的恢复不该继续节流后面一次不相干的故障，
  否则一路流恢复后正常播放数秒、再次出问题时会白等完整个冷却窗口。

## [1.3.0] - 2026-07-25

### 新增

- 三个可选播放器适配器子路径：`@babywbx/liveflow/dplayer`、`@babywbx/liveflow/videojs`
  和 `@babywbx/liveflow/xgplayer`，共享同一套受管播放器生命周期，均按各自的包体预算门禁
  单独计量。

## [1.2.0] - 2026-07-25

### 新增

- 原生 `<video>` 适配器新增可选 `binding`：调用方接管取源与卸载，用于把 MSE 播放器接入
  控制器的 generation 门禁。省略时行为不变，仍走 `src` 直连。

## [1.1.0] - 2026-07-25

### 新增

- 事件横幅呈现器（`@babywbx/liveflow/overlay/banner`）：有界活动集合、字号阶梯与截断、素材失败
  就地降级为紧凑样式、注入式渲染面，平台素材与文案仍留在调用方。
- 播放器控件显隐控制器 `@babywbx/liveflow/chrome`：移动唤起、空闲隐藏、pin 计数、
  focus-within 与播放期常驻，时间走注入的 `Clock`，与框架无关。
- 多路宫格布局模块 `@babywbx/liveflow/multiview`：网格阶梯、等比瓦片盒，以及列与行成对给出的
  显式 CSS 轨道声明。
- 连续性快照新增 `healthySince`：当前健康连播的起始时钟读数，调用方据此清除重试退避，
  不再把「地址取到了」误当成「播放成功了」。
- 连续性新增 `suspended` 状态与 `resume()`：浏览器省电暂停（`AbortError`）与自动播放
  拦截（`NotAllowedError`）不再被当作换源失败。
- 可注入的 `PageActivitySource`，以及基于 `visibilitychange` 的
  `@babywbx/liveflow/page-activity` 实现，页面重新可见时自动续播。

### 变更

- `SourceTransitionError` 新增脱敏的 `reason`（仅上游错误类名），仍不携带 `cause` 与
  上游 message，避免签名媒体 URL 外泄。

## [1.0.0] - 2026-07-23

### 新增

- 连续性控制器：generation 门禁、无闪烁首帧交接、柔性追帧与有界恢复。
- 原生 `<video>` 与 ArtPlayer-like 可选 adapter。
- 有界弹幕调度器与安全结构化 DOM renderer。
- 实时事件引擎、renderer registry 与显式共享的跨实例预算协调器。
- 结构化诊断、类型化错误、默认上限与完整公开参考。
- 四路与九路合成及真实 DOM 耐久测试、三浏览器生命周期测试和包体预算门禁。
- 延迟加载示例、双语 README、教程、操作指南和架构说明。

### 安全

- 核心零运行时依赖，模块求值不访问 DOM。
- 上游文字只通过安全文本 API 渲染，资源只通过调用方 resolver 加载。
- 所有长期运行集合、监听器、计时器、DOM 节点池和字符串都有明确上限。
- 构建不生成或分发 sourcemap，错误与诊断不包含媒体 URL 或原始消息。
- 销毁不等待无法结束的候选播放器创建，迟到资源仍会独立回收。
- 默认资源渲染器拒绝非 HTTP、HTTPS 或 blob URL。
