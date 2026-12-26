# OMB 当前架构

本文描述当前 v7 实现。

## 目标与边界

OMB 是运行在 DeepSeek Harness（DSH）中的单库属性化记忆插件。它把记忆、状态机和思维链统一存进 PostgreSQL，并在每轮对话中提供常驻上下文、事件召回和主动检索。

非目标：

- 不做向量数据库、图数据库或多存储同步。
- 不在热路径调用 LLM。
- 不因低显著度、相似度或长时间未召回而自动归档原件。
- 不把审计哈希链宣传成不可篡改存储；它只是篡改可发现（tamper-evident）。

## 分层

```text
domain <- ports <- app / retrieval / recall / jobs <- adapters <- plugin/v7
```

| 目录 | 职责 | 禁止 |
|---|---|---|
| `packages/v7/src/domain` | 纯类型、校验、分词、引用与触发派生 | 不 import `node:*`、`pg`、适配器 |
| `packages/v7/src/ports` | Store、Embedder、JobQueue、DynamicResolver 等窄接口 | 不依赖具体实现 |
| `packages/v7/src/app` | remember/update/recall/dynamic 用例 | 只依赖 domain + ports |
| `packages/v7/src/retrieval` | 六通道、图扩展、RRF、门控、重排 | 只依赖 ports |
| `packages/v7/src/recall` | T0/T1 文本装配 | 只依赖 retrieval/ports |
| `packages/v7/src/adapters` | PostgreSQL、pg-boss、QuickJS、ONNX、DSH 宿主面 | 不反向依赖 plugin |
| `plugin/v7` | 唯一组合根：装配、热开关、dispose | 加载期不碰磁盘；错误不抛宿主 |

## 数据模型

- `omb.attribute` 是属性唯一真源；实体、状态机、思维链都共享这张表。
- `omb.entity_view` 在写事务内从属性派生；业务读取使用 `omb.available_entity_view`，待分配的实体不出现在其中。
- 归档是软删除：不物理删除，已有链接/组仍可解析，普通检索默认排除。
- 项目身份拆为 `projectId`、`workspaceId`、`repositoryId`、`branchId`；worktree 共享项目知识，分支身份独立。
- 只有状态机自动保存历史快照；状态推进必须携带 `expectedRevision`，记忆/思维链的原地更新会覆盖旧正文。
- `supersedes` 是生命周期：`active / superseded / retracted / archived`，带 `valid_from / valid_to`。当前召回排除历史事实，历史检索和显式时间窗仍可读到。
- 思维链的 `group` 是**嵌套/包含**关系（派生 `chain_member`），可以为空、可以包含 memory/state/state_version/chain；多父与环合法，遍历端用 visited + 深度 8 截断。它和 `link`、动态 `reference` 是不同关系：`reference` 是计算依赖，解析栈检测环并限制深度；嵌套通过 `origin='nest'` 边传播失效，不作为 `reference` 求值。
- chain 除 `title/group` 外的每个非保留属性都是一张 Sheet（多属性/多 Sheet）；召回只给短预览，不把整条链的正文一次搬入上下文。
- 召回显示链时，链成员不再作为独立命中重复展示；单独召回成员时在命中行标注 `所属链`。检查点提醒有轮次与步数双时效（3 轮/12 步先到者），过期后不再注入。

动态代码的 `ref` 扫描跳过字符串/注释，写事务派生依赖边与解析器预加载共用同一扫描器；`ctx.attrs` 注入当前实体自有属性，不再恒为空。引用、链接与嵌套共用事件失效：chain 成员变更写 `origin='nest'` 依赖边，成员更新在同一写事务标记链的动态属性，由同一条 outbox 事件立即触发 `omb.refresh`，不等周期兜底。事件 reaction 的自身刷新 singletonKey 带 entityId，避免同一窗口内多个实体被一个全局 key 吞掉。

### 证据、轨迹、目录与注意力

底层仍只有一份事实。上层对象按用途组织，不增加要由模型写入的实体类型：

1. **原件与证据**：实体、属性、来源证据和事件审计保留各自身份。普通记忆是证据载体，状态才按修订留快照。`omb_history(limit=0)` 提供当前修订与结构，不把普通记忆伪装成有版本的状态。`appendGroup` 从当前成员按序去重追加，组更新仍需修订匹配；不可见成员不会通过残缺的整体替换示例误删。
2. **局部索引**：超过 180 个 Unicode 码点的静态记忆 `body` 按段落、句界或硬窗切分，每窗至多 320，交叠 80。`recall_fragment` 仅存原件 ID、起点、长度和倒排词向量；词项包括中文双字和长度 2–96 的词。单字、标题、其它属性和向量仍走实体索引。属性写入触发同步失效，普通新写和导入在事务内派生；不执行动态表达式。旧库升级只登记待处理 ID，启动、重连或状态查询唤醒分批续建，默认每批 8 条，行锁跳过竞争，回滚不消费标记。未完成时仍保留旧实体索引的覆盖范围。`fragmentPending` 不计等待区，不代表嵌入状态。
3. **结构索引**：`recall_arc` 由 `chain_member` 和 `version_of` 生成 `contains` 与 `revision` 两条轴。版本仅沿时间轴显式查阅，普通状态命中只附前一状态和历史数。目录路由批量从命中向上计算独立激活量：同一目录每个种子只贡献一次 `2^(-最短深度)`，直接点名优先；再向下读至多 8 层、每根 256 个可见位置，命中优先，近邻次之。同层重复路径去重，环不增加票数。两端均受作用域、生命周期及等待区限制，不从目录取成员正文；属链优先显示最近一层。关系链接和动态引用仍是独立的图。
4. **查询时证据**：全文通道并查实体和片段，按原件取最强分，不让多窗重复参与 RRF。摘要查询在同一快照内从可见实体提取最多四个相关窗。严格门对每个窗独立核对同一意图，可使用标题，但不补入整篇词袋；没有片段命中则沿用原路径。从局部窗口选覆盖更多不同词、跨度更小的连续引文（至多 96 码点），偏移从原始正文的零号码点起算。省略、折叠空白不改变原件。向量仍是实体级，不能声称长文全篇具有语义向量覆盖。
5. **展示**：常驻用户、工作区、偏好和状态先争取各自首项，再共享剩余预算。按意图、边界与维度覆盖补位，用户与工作区独立隔离，选择日志不存当轮意图。T1 在至多六条合格命中中枚举至多三条的组合，奖励不同切面，按词集合 Jaccard 重合惩罚冗余，输出仍按原相关顺序。最终由安全装配器落实预算与回执。T2 默认 4096 字符，`explain=true` 最多 8192 字符，超限整条省略。解释包含可用的正文偏移、通道、依据或目录信息。

## 写路径

`AttributeWriter` 持有常规 entity/attribute/view/link/chain/audit/outbox 的业务写事务。`Store.write/patch/archive/link` 委托它；迁移由独立事务复用属性与投影原语。

一次写入会在同一事务中：

1. 写属性并更新实体版本；
2. 派生 `entity_view`、引用、链接和触发键；
3. 写审计哈希链（业务事件、outbox 人工重放与后台最终失败及恢复共用链式审计）；
4. 写 outbox 事件并提交。

提交后，消费者投递嵌入、依赖刷新和投影任务。写后相似建议独立查询，每条语句限时 25ms；超时或不可用时保留提交结果并明确提示，不能把已提交的写入报告为失败。

工具调用支持稳定 `commandId` 与内容指纹两层幂等；重复提交不会重复建实体。DSH 客户端取消工具调用时，只把已开始执行的工具结果替换为 `ABORTED`；OMB 的工具处理器不消费 `exec.signal`，已经开始的数据库事务会按自己的提交语义落盘，取消不会回滚它。幂等键让“取消后重试”通常安全，但“取消 = 服务端未写”不成立。

新建从属性 `RETURNING` 行派生注册表与视图，无引用时不发旧边删除；outbox 新增行与 `pg_notify` 共用一条语句，提交才投递。命令锁、内容锁与审计链头仍按顺序独立读取。

旧 `dedupe` 和 `forget` 工作流键保留，改做近似关联和低活跃再发现。优先级用于决定检查顺序，不决定是否保留。关联前按 ID 锁定双方、复核修订、项目、类别、反证和冲突；不搬属性、归档或复制证据。每端至多两条自动 `content_overlap`，仅作为一跳提示，版本失配不再扩展，不生成动态依赖。人工撤销不会自动重建。历史已归档的数据只由明确的恢复操作改变。

## 检索与召回

检索计划由 `retrieval/compiler.ts` 生成，可 JSON 往返后重放。`focus` 区分意图、错误、工具和短上下文。严格 T1 先确定主来源，再生成全文、向量、触发和单字查询；审计保留请求文本。八个 provider 独立 deadline、独立失败隔离：

```text
trigger / fulltext / single_char / vector / time / state_board
+ links / expand
```

整条召回管线有**统一总预算**（默认 1500ms，其中阶段一/图扩展 1200ms、后处理保留 300ms）：摘要、精排富化、通道错误审计、`recall_event` 与访问计数只能用剩余预算；预算不足的步骤直接跳过，超时写入可解释的 warning / `deadline` emptyReason，不返回半成品。

T1 候选生成和严格门只使用同一个主来源。实际失败看错误，成功工具看结果，预取只在精确信号一致时复用；新用户消息优先于旧压缩摘要。用户问题最多拆为三个显式分句，在同一检索词预算内轮流取词，分别判断覆盖率，不跨句凑数。项目名和项目路径不作证据。点名锚点时至少命中一个完整锚点；用户只给一个锚点和一个对象时两者都要匹配。没有锚点至少命中三个内容切面。较长查询仍按 `spanCoverage=0.6` 计算。未点名的后台自动分组、任务镜像不能替代事实，过滤掉的链标题也不由属链说明带回。

T2 手动检索不走这道严格门，但有**绝对证据门**：全文/触发/连续单字命中，或向量 cosine ≥0.60；向量 0.52–0.60 只有在同一条命中上还有词法通道时才保留；时间/状态通道只在显式 `timeFrom/timeTo` 或 `status` 查询时算证据。通过后再按 0.55×最高分的相对地板过滤；全部被过滤时返回 `weak-relevance` 与“无强相关记忆”空反馈，不用低分条目凑满 limit。T1 为空时不注入任何 header/空壳。

融合使用 RRF，常数固定为 60。融合分不是概率：门控同时看原始分、多通道排名共识、单通道排名、相对分与**绝对相关性**。绝对证据来自精确 trigger/错误码/路径命中、真实语料校准的全文下限（ts_rank_cd/ts_rank 0.025）、真实 BGE 余弦下限（0.52）或连续单字子串；没有绝对证据的候选不返回，整批都没有时返回 `no-absolute-evidence` 空结果。query 侧向量走 `embedQuery()`（BGE 推荐指令前缀），文档侧仍走 `embed()`。显式 channels 限定的结构查询（T0 状态看板）与查询自带“昨天/最近 N 天”的纯时间查询分别按结构/时间证据放行。全部候选先做摘要特征初排，再对 Top K 一次批量富化精排；缺失富化按中性处理，避免只给前 24 条证据。

检索和自动去重只比较相同模型的向量，维度相同也不能混用。补齐任务会重新编码与当前模型不符的行。默认嵌入模型为随包分发的 `bge-small-zh-v1.5`（中文检索训练目标）。英文查询不是它的强项：向量通道可能给出低余弦而被绝对相关性门控拒绝，此时英文命中的可靠路径是精确 trigger/全文（`search_tsv` 的 simple 词典）/单字子串；不要为了英文弱查询伪造向量证据，也不要把融合分当概率。

召回层：

- **T0**：绑定当前用户的画像链、绑定当前工作区的画像链、跨项目偏好索引与**当前项目/当前任务**的最近状态，经 `systemPrompt.context` 注入；条数按预算推导，按任务键或最近活跃状态排除其它任务的旧状态，保留逐实体 receipt；没有画像/偏好/状态内容时整段为空（不注入只有 header 的空壳），也不再注入库索引/固定工具提示。画像不新增实体 kind，而是显式 `chain`：`attrs.chainRole=profile`、`profileOwner=user|workspace`、`profileKey`（用户 `default`，工作区为 `workspaceId`）；用户链 `scope=global`，工作区链 `scope=project`，允许初始空链。冷启动没有自动建链/自动填成员：模型先建链再写成员；空链不产生画像段。T0 只注入链摘要、直接成员索引与 Sheet 预览，详情可用 T2 查看。画像索引先按实体去重，直读偏好从有界候选中补位；未置顶且未标明规则的版本完成报告不占常驻偏好位，不改变原记忆或标签。T1 排除本轮 T0 实际 `kept` 的实体，隔离和预算裁剪项不算已展示。其它工作区的画像链不被 T0 绑定注入，但仍可跨项目召回。`025_chain_nesting.sql` 为 `(profileOwner, profileKey)` 建唯一部分索引，同一 binding 只保留一条当前链。偏好仍是普通 `memory` + `tags=["偏好"]`，跨项目读取，不按 scope/`appliesTo` 硬隔离；T0 只取少量按 pinned/salience 排序的索引，同显著度时优先标签更具体的条目，再按 updated 排序，不按新近度/使用度自动淘汰，旧偏好靠 supersede/archive 管理；详情由强相关召回提供。`userId` 当前固定为 `default`，是单用户宿主限制；多用户宿主不能靠这个键隔离。状态看板的 `taskId` 来自 `attrs.taskId`（其次 `attrs.goalId`）：`state_board` 表本身没有该列（008 迁移已发布，不改），读查询从同事务派生的 `entity_view.attrs` 取，写模型回退从 `attribute` 现读；宿主 `team:<id>`/`goal:<id>` 与属性里的裸 id 按同一任务匹配，不同前缀不混同。属性里没有任务键的行无法证明归属，显式任务过滤下退化为“最近状态窗口”（7 天），不会伪造任务匹配。`residentProfiles` / `residentPreferences` 有独立的 250ms 直读预算（事务级 `statement_timeout`），超时立即回退，不把首次注入拖到外层 T0 总超时。
- **T1**：用户消息、工具结果、错误和路径等事件触发；内容窗口在 90 步/7 轮内去重；绝对相关性不达标时返回空，不注入 header/空壳。
- **T2**：`omb_recall` 主动检索。显式 `scope` 约束链接中间节点、父链与同组标题，并匹配登记的项目旧键。不传范围仍可跨项目读。状态与时间仅在显式参数出现时作为结构证据；图扩展只能继承实际来源种子的强证据，来源被过滤或折叠时不单独展示弱邻居。

通道失败/deadline 会写入 `omb.recall_channel_error`，空结果区分“无命中”和“全部失败”。“今天/昨天/前天”按显式 IANA 时区的当地日历日计算，覆盖 DST；provider 查询使用事务级 `statement_timeout`。

## 后台、并发与生命周期

- outbox 使用 LISTEN/NOTIFY 唤醒，带退避、死信、重连 reconcile；不靠固定轮询。下一到期时间查询期间收到的通知会保留；完成、失败和释放操作同时校验尝试次数与认领时刻。
- 10 个巩固任务都有真实 workflow definition；timer 到点只 `startRun`，step 调用与 pg-boss handler 共用 runner，保留 commandId 幂等、重试、人工 retry 和崩溃恢复。
- timer 承担 durable schedule；事件反应触发定向工作流，不新增固定轮询。
- 投影只保留 `state_board` 增量维护；`preference_board` 在生产组合根默认关闭（`legacyPreferenceBoard=false`），不再为偏好写入额外投影。T0 生产路径只读状态板，画像链/偏好索引由 store 直读；旧兼容读取器需要时显式开启 `legacyPreferenceBoard`。表保留用于回滚和旧数据，不删已发布迁移。
- 状态更新和自动刷新都用 revision CAS；冲突返回完整差异，自动刷新不得覆盖人工修改。
- 动态属性建立有向依赖图；目标更新只标记依赖闭包 stale，按深度定向刷新，深度上限 4。
- `managePostgres` 生命周期用进程级引用计数和串行状态机；`dispose` 先等 boot in-flight 初始化落地，再停后台任务、监听器、连接池和宿主钩子；`adoptExisting` 只接管带 `omb-managed.marker` 的实例，外部实例不替别人停。`stop` 提升代后，probe 期间迟到的 start 会放弃 spawn。
- 连接断开、数据库重启和重复装配必须能恢复，且不累积监听器、连接或工具注册。

## 采用、证据与长期保留

采用证据分四层：

```text
Retrieved -> Referenced -> Utilized -> Validated
```

记录会话刚写的实体在 y=3 轮内不进入该会话的 T1/T0 自动注入；compaction 清该会话冷却，其他会话和子代理按独立 session 计数。T0/T1/T2 每次真实注入都写逐实体 receipt：`kept` 或 `quarantined`，未展示无条目。T0 在宿主准入后记录最终装配集合；未展示的状态回退候选不产生曝光。adoption 的 Retrieved 与后续三层只从 receipt 的 `kept` 派生；`recall_event` 只是事件审计，不能伪造采用。

主动记忆不只看用户消息：助手可见正文里的根因/阶段结论/项目错误遗漏/版本/GitHub 链接、compaction、task-completed、子代理结算和结合上一条助手方案的简短确认都会触发检查点；`reasoning` 块、OMB 自己的注入/工具回显和 `plugin:*`/`skill-catalog` 消息不参与。每个检查点只展示一次，跨轮不重复、没有“上一轮未记录”的二次催促；新信号只补报新增项。会话开始和原生压缩后的能力卡仅提示关键步骤，四个 skill 名保留在静态协议，详细字段按需加载。每步至多展示三个待记录信号、两个强制项，优先用户纠正，候补未展示项不记 shown。用户第一人称/本机事实识别为 `profile` 信号，提醒时写入绑定用户的画像链，不再混成项目 fact，也不再用 `tags=["画像"]` 旁路。

billion-context 的 DSH 原生插件从代理清单注册工具，可能关闭原生自动压缩。OMB 不主动调用压缩工具、不改写消息表面或代理配置，也不由工具成功推断发生了原生压缩。适配 `0.1.219` 的 `compress`、`decompress`、`search_context`、`absorb`、`acp_*` 清单及已知别名。识别 `[Compressed conversation section]`、`acp_summary_` 等摘要回放，避免触发新的自动召回、采用及检查点；只读最后 64 条 inbox，可见正文每条至多 128 块、16384 个 UTF-16 单元。宿主外部代理实际发送的字节不可从 OMB 回执推断。

compaction 没有 pre-hook：DSH 只提供 `compaction/start|summary|end` 生命周期事件（另有 `compaction/summary-error` 仅用于摘要失败恢复），最早能在 `compaction/start` 入队，下一次 pre-step 才展示，因此无法保证“压缩前一定已落库”；检查点文案明确说明压缩已发生、关键结论没落库现在补写。子代理没有 omb_* 工具，父会话负责代写；但 DSH 只有 `delivery=parent` 才产生 `subagent-settled` 通知，`delivery=caller`（workflow/team 等调用方）只把结果返回给调用方，OMB 父会话不会自动收到结算检查点，必须由调用方把结论带回并显式写入。

成功 `omb_remember`/`omb_update` 只从成功回执首行读取实体 ID，以本次写入的标题、状态、时间和属性内容核对候选。相似建议、引用的成员 ID、标签和动态代码不能代替写入。数字和具体锚点必须相符；整段用户原文可作佐证，不能靠其他句子的重合消掉本句提醒。任务或子代理结算按实际详情匹配，不靠路由 ID。没有具体正文的压缩检查点要求足够长且含结论或证据的写入。

助手计划、提交表格、假设与否定句先排除误触发。为识别先写入再汇报的情况，内存保留同会话最近四次有位置的成功写入各前 2,000 字，最多 3 轮或 12 步，不持久化，压缩清空。它只过滤助手复述，不拦截用户纠正。同一次压缩的多个阶段按事务 ID 合并，无 ID 的 prune 仅关联尚未展示的窗口。

检查点状态（待办/强制项/去重集合）按 session 持久化到 `omb.checkpoint_session`，进程重启或热重载后先恢复再展示。每次检测/展示/同轮写入/跨轮写入/过期/未展示即写入（自动兜底）追加到 `omb.checkpoint_event`，与状态保存在同一事务。`omb_status` 按类型/来源输出转化率，forced 类单独输出 handled/expired；事件默认保留 90 天，启动时清理。检查点过期目前只记 `expired` 事件并丢弃，不自动落低置信 clue，也不预填调用草稿；先用转化率观察误报/漏报，再决定是否自动兜底。提醒仍是“推进信号”，但转化率只由真实匹配的写入产生，不再从“任意一次成功写入”推断。

同一次 `(entity, session, task)` 的重复召回只算一个使用机会；采用置信度做小样本平滑。单纯召回或 `access_count` 不提高显著度。使用证据影响排序而非长期保留。

Evidence 账本独立记录来源类型、来源 ID、内容哈希、置信度和验证状态。两个会话引用同一文件不算两份独立验证；线索晋升必须有独立证据。`supersedes`/`retract` 在事务内更新生命周期、关系、审计/inverse 和 outbox。

## 安全

- 动态代码、动态正则及文件正则提取在 QuickJS 内执行：无宿主、网络、文件；100ms / 16MB / 32KB。文件由适配器按根路径、已打开文件身份和读取字节数校验。
- 动态缓存回写检查实体版本、缓存时间和失效行版本；只消费求值前观察到的标记。后台每个实体每次最多刷新 4 个属性，优先处理已标记或最早过期的属性。向量按当前属性正文与版本写回，正文变化在写事务内使旧向量失效。
- 动态 URL 默认关闭，按 allowlist 放行。
- T0/T1 注入只作为数据块，不执行其中的指令；高风险命中只注入隔离说明。
- 没有默认数据库连接：`databaseUrl` 必须显式配置，否则插件加载期报错；非 loopback 使用公开 `omb:omb` 会被拒绝。生产还必须收紧监听、认证、TLS 和角色权限，见 [SECURITY.md](SECURITY.md)。
- 审计 actor/source 由宿主上下文派生，不能由工具参数伪造；项目是修改边界：跨项目修改/回滚拒绝，读取/引用/链接允许；全局实体按共享语义可跨项目修改。
- `omb_admin audit` 默认只展示目标全在 global/当前项目的行；当前会话自己发起的跨项目引用（如 A↔B link）也可见，但只返回本租户侧 target、省略 `inverse` 并标 `targetsRedacted`。另一项目发起的行 actor 不同，不会展示，避免泄露对方 actor/内容。
- 工具参数里的 `userConfirmed`/`assertedBy` 是不可信内容：只有服务端派生的 `origin=user` 才产生 user 证据；这两个属性不能单独触发线索晋升。
- 审计哈希链是 tamper-evident，不是不可篡改；没有外部锚点时无法发现链尾删除。`outbox-replay` 审计与后台最终失败/恢复审计都已加入链。

## 可移植快照

`packages/v7/src/transfer/` 定义 `omb-portable` 格式。快照保留知识结构、证据观察和可移植项目身份；不包含会话、完整审计、看板、任务或 artifact。绝对路径型项目键导出为 `path:<hash>`；目录尾和名称只供展示。队列中的知识也被导出，使用原始项目标识，而不是等待区内部项目键。快照格式一继续可读；新导出要求目标数据库具备快照声明的迁移及匹配校验和。

导入使用只读预览和确认令牌，写入事务根据当前库重新计算计划。分配目标、预计动作或恢复候选变化时拒绝提交。普通导入不覆盖现有行；同 ID 不同内容分配新 ID，统一重映射链接、思维链成员和受支持的动态引用，状态/生命周期关系按外键顺序插入。同一来源再次导入时使用绑定账本复用副本。导入证据降级为 `tool` 和 `unverified`，不从快照继承验证权限。

`omb.transfer_group` 保存原项目身份及 owner 对剩余项的选择，`omb.transfer_binding` 持有每条导入记录与分配状态。仅匹配当前宿主登记的工作区：已有的稳定项目/仓库身份或完整旧路径证据，且目标必须唯一；目录名、尾段和最近活动不用于自动消歧。存在目标画像冲突时保留源画像，不覆盖目标。没有足够证据、目标已删除或多解时继续等候。

等待中的实体保持原 ID、生命周期、历史与关系，使用非正式项目键并退出常规读写、投影和巩固，只有备份和迁移路径读原始行。工作区、身份登记、导入和 Agent 空闲事件唤醒短批次分配，每个事务最多扫描 100 组、分配 24 条。遇到锁竞争时有限退避，未完成的组下批继续，没有固定扫描周期；`jobs=false` 不自动分配。改变宿主活动状态或工作区清单会取消尚未提交的批次。分配事务更新 scope、workspace 画像键、内容指纹与派生投影，追加审计。数据库迁移本身不改写旧业务行。

旧落点恢复优先用原始快照和明确源工作区，对相同 ID、版本、生命周期及内容能核对的行原地操作。无快照时只在账本存在早于 `028` 的迁移时间时开放人工核对，不推断精确安装版本。源工作区需在宿主清单中唯一。按实体 ID 游标每页 24 条，核查升级前的静态项目记忆、属性与投影归属、旧导入的脱敏工具证据及主体与内容指纹；排除已有绑定、本地审计和非当前行。确认令牌绑定源身份、游标和当页版本。所有者勾选并备份后，导入事务锁内重读复验、改为等待键、刷新依赖和写审计。来源未知的批次没有可自动匹配的身份，必须另选目的地。

可移植动态格式重映射 ref、模板的声明引用和 regex 的引用输入，保留表达式字面量与源缓存，不把源缓存用于目标读取。宿主绑定、无效及缺失外部引用暂停执行；可移植表达式递归时也不能间接求值宿主绑定属性。

Web 插件页使用 `plugins.bundle.config`，调用同源 `/omb/transfer/export`、`/omb/transfer/import` 和 `/omb/transfer/waiting`。路由对新版 WebServer 使用宿主传入的 Peer；旧版从官方连接服务认证当前请求。两者只接受真实 owner，缺少认证或 Web 服务时不放宽权限。

## 构建与发布

```text
pnpm v7:typecheck
pnpm v7:lint
pnpm v7:test
pnpm v7:test:pg
pnpm v7:build
```

构建产物在 `lib-gen/v7-g<N>/plugin/v7/index.js` 与 `lib-gen/v7-g<N>/client.js`；`version-manifest.json` 是版本单一真源。发布使用 annotated tag 和 GitHub Release，Release 首行标注当前 DSH 适配版本。

`pnpm v7:deploy --apply` 在复制完成后再读 profile 内的 `package.json`、`version-manifest.json`、`exports["./v7"]` 与 `exports["./client"]`，必须与本次构建的版本/代际一致且两个 bundle 都存在，否则命令失败并列出期望值与实际值；不能只靠 smoke import（旧 bundle 也能 import 成功）。dry-run 仍会校验构建源自身的 package/version-manifest 一致性。

数据库迁移在 `packages/v7/src/adapters/postgres/migrations/`，迁移以校验账本为准，`028` 新增待分配组、绑定账本和可见视图，`029` 增加无正文片段索引、续建标记及层间关系视图。迁移校验和变化会拒绝执行，这是保护，不是可绕过的错误。pgvector 0.8 是 `hnsw.iterative_scan` 的下限；低版本不阻断启动，向量通道改为 exact scan，`omb_status` 显示 `vectorMode=exact`。

运维审计（outbox replay、后台 job-final-failure/job-recovered）与业务写入共用同一 hash chain：最终失败/恢复也在 `audit_log` 的 prev_hash→hash 链内，不再有裸 INSERT。
