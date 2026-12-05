# 页面搜索输入防抖：主流 UX 与先进前端实现调研

2026-12-05 · 面向 AI DB Console 对象搜索。本文只采用设计系统、产品官方文档、W3C/WCAG、MDN、Vue 和搜索产品官方技术资料。文中将“来源明确说明”与“项目建议”分开；具体毫秒数均不代表跨行业标准。

## 一、结论摘要

当前实现的基础并发模型良好：尾随防抖、立即取消旧请求、最新请求序号、工作区上下文隔离、保留旧列表以及 Enter 立即提交均已具备。优先工作应是：

1. 补屏幕阅读器状态播报和稳定的加载状态；
2. 让空查询清除立即恢复未筛选列表；
3. 增加包含防抖时间在内的端到端遥测；
4. 验证中文 IME 与 Enter 的组合行为；
5. 最后再依据数据评估 200ms、250ms 或其他参数，不先为调数字而调数字。

## 二、防抖延迟：有产品建议，没有通用行业标准

### 来源明确说明

| 来源 | 明确内容 | 应如何解读 |
|---|---|---|
| [Algolia：Improve performance](https://www.algolia.com/doc/guides/building-search-ui/going-further/improve-performance/js) | 防抖应与用户输入速度匹配；其文档称 200ms 是优选值，超过 300ms 会开始损害体验。示例还会按网络状况启用或关闭防抖。 | 是 Algolia 搜索产品的体验建议，不是 W3C 或行业标准。 |
| [Elastic Search UI：Search as you type](https://www.elastic.co/docs/reference/search-ui/guides-using-search-as-you-type) | 建议搜索即输时增加防抖，示例使用 `debounceLength={300}`。 | 是官方示例值，不是“搜索框必须为 300ms”的规定。 |
| [Elastic SearchBox API](https://www.elastic.co/docs/reference/search-ui/api-react-components-search-box) | `debounceLength` 用于控制等待时间、避免过多请求；`onSubmit` 支持显式提交。 | 防抖与 Enter 提交可以并存。 |
| [Carbon Components Svelte：Search](https://svelte.carbondesignsystem.com/components/Search) | 默认 `debounce=0`，此时仅 Enter 发出搜索；示例使用 300ms，并明确防抖不会延迟输入值本身的绑定。 | 说明“输入回显”和“发出请求”应分离，也说明不同产品的默认策略不同。 |
| [GitHub Primer：Search](https://primer.style/product/scenario-patterns/search/) | 反馈快且能帮助用户缩小范围时随输入更新；查询较慎重或结果较慢时等待显式提交。没有给出固定防抖毫秒数。 | 应按查询成本和反馈速度选择模式，而不是套用固定值。 |
| [PatternFly：Search input](https://www.patternfly.org/components/search-input/design-guidelines) | type-ahead 随输入筛选，无需 Enter；显式提交模式则使用搜索按钮。没有给出固定毫秒数。 | 两种模式都是主流设计模式。 |

W3C/WCAG 和 Vue 官方文档没有规定搜索防抖应为 200、250 或 300ms。Google 的 INP“良好”阈值为 200ms，但 INP 测量的是交互到下一次绘制，不包含有意设置的防抖等待和后续网络结果，**不能据此推导搜索防抖必须为 200ms**。[web.dev：INP](https://web.dev/articles/inp)

### 项目建议

保留当前 `apps/web/src/explorer/useConnections.ts:93-99` 的 250ms 作为待验证参数。它处于上述两个搜索产品给出的具体数值之间，但这只能说明“值得测试”，不能证明它对 AI DB Console 最优。

项目已有本机“列表提交至可见”P95 34.6ms，但明确不含 250ms 防抖，见 `docs/workbench-validation.md:15-19`。因此应分别测量：

- 最后一次输入到请求发出的实际等待；
- 请求发出到最新结果可见；
- 最后一次输入到最新结果可见的端到端时间。

远程数据库、冷缓存和本机热缓存必须分组，不宜直接合并。

## 三、输入反馈、旧结果和加载状态

### 来源明确说明

- Primer 要求搜索运行、无结果和失败均有明确反馈；加载时可使用输入框加载态、骨架行，并在结果容器设置 `aria-busy="true"`。正常结果变化还应通过礼貌播报区域通知屏幕阅读器。[Primer Search](https://primer.style/product/scenario-patterns/search/)
- Carbon 将搜索区分为显式提交的 basic search 和随输入执行的 active search；后者适用于用户能从持续反馈受益且服务器能承受查询负载的场景，并要求无结果时提供后续动作、显示结果数量。[Carbon Search pattern](https://carbondesignsystem.com/patterns/search-pattern/)
- Algolia 的 `stalledSearchDelay` 默认示例为 200ms，即搜索稍作停滞后才显示加载指示，避免快速请求造成无意义闪烁。[Algolia loading indicator](https://www.algolia.com/doc/guides/building-search-ui/going-further/improve-performance/js#add-a-loading-indicator)
- Primer 的通用加载指南建议不足约 1 秒的过程不显示加载态，以免闪烁反而让产品显得缓慢；这是一般加载建议，与 Algolia 的具体默认值不同，不应合并成新的“标准”。[Primer Loading](https://primer.style/product/ui-patterns/loading/)

### 项目现状

- 输入值本身即时更新，未因 250ms 防抖而延迟回显。
- 输入变化时不会清空 `objects`；只有最新有效响应才替换列表，见 `apps/web/src/explorer/useConnections.ts:112-116`。这已满足“保留旧结果”。
- `ObjectList` 仅在非加载且列表为空时显示“没有匹配”，避免请求中的假空态，见 `apps/web/src/explorer/ObjectList.vue:20`。
- 加载反馈目前为列表底部“加载对象…”，见 `apps/web/src/explorer/ObjectList.vue:28`。
- 加载状态存在不一致：有在途请求时继续输入，旧请求被作废后其 `finally` 不再清理 `browsing`，可能使加载文案覆盖防抖等待期；没有在途请求时，则要等定时器触发后才进入 `browsing`。

### 项目建议

保留旧列表，不在每次击键时清空或替换为骨架屏。将三个概念区分清楚：

1. **输入待执行**：正在等待防抖，旧结果仍可查看；
2. **请求进行中**：已有网络请求，但旧结果继续保留；
3. **最新结果已完成**：替换列表并更新结果状态。

快速请求不显示加载指示；只有确实停滞时才出现局部、低调的提示。不要禁用输入框，也不要因等待而阻断旧结果的查看。错误时保留旧结果，同时提供明确错误和重试入口。

## 四、空查询、清除和 Enter

### 来源明确说明

- Carbon 的搜索组件支持 Enter 提交、Escape 或清除按钮清空。[Carbon Search usage](https://carbondesignsystem.com/components/search/usage/)
- PatternFly 的 type-ahead 模式无需 Enter；显式搜索模式则提供明确提交入口。[PatternFly Search input](https://www.patternfly.org/components/search-input/design-guidelines)
- Algolia 的查询 API 将空字符串定义为返回全部记录。[Algolia query parameter](https://www.algolia.com/doc/api-reference/api-parameters/query)

### 项目现状与建议

- Enter 已通过 `@submit.prevent="refreshObjects()"` 立即执行，见 `apps/web/src/workspace/Workspace.vue:82-84`。
- `refreshObjects()` 开头会清除待执行定时器，因此 Enter 可绕过剩余防抖并避免随后重复请求，见 `apps/web/src/explorer/useConnections.ts:101-104`。这一行为应保留。
- 当前清空输入仍走 250ms 防抖。建议把“查询变为空字符串”作为立即执行分支，恢复未筛选第一页；不需要新增 API，继续使用 `search=''` 即可。
- 不建议为了所谓通用最佳实践增加“至少输入 2/3 个字符”限制：数据库对象名可能很短，且空查询承担浏览全部对象的职责。
- 原生 `type="search"` 的 `search` 事件属于非标准特性，不建议为它重写当前表单和 `v-model` 路径。[MDN search event](https://developer.mozilla.org/en-US/docs/Web/API/HTMLInputElement/search_event)

## 五、AbortController 与最新请求优先

### 来源明确说明

- `AbortController` 可中止一个或多个异步操作，包括 fetch 请求、响应体消费和流。[MDN AbortController](https://developer.mozilla.org/en-US/docs/Web/API/AbortController)
- fetch 被取消后 Promise 会以 `AbortError` 拒绝；响应头已返回但响应体尚未读完时，取消也会使读取响应体失败。[MDN Using Fetch](https://developer.mozilla.org/en-US/docs/Web/API/Fetch_API/Using_Fetch#canceling_a_request)
- Vue 官方建议在 watcher 失效时清理过期异步副作用；Vue 3.5 提供 `onWatcherCleanup`，也支持 watcher 回调的第三个 `onCleanup` 参数。[Vue Watchers](https://vuejs.org/guide/essentials/watchers.html#side-effect-cleanup)
- Vue 官方同时提醒同步 watcher 不参与批处理；当前只监听简单字符串，没有必要为此单独重构，但不应把 `flush:'sync'` 扩散到复杂数组或高频同步修改。[Vue callback flush timing](https://vuejs.org/guide/essentials/watchers.html#callback-flush-timing)

### 项目评估

当前三层保护应全部保留：

- `listController.abort()`：尽量停止不再需要的网络等待；
- `objectRequest`：即使取消不及时或响应已抵达，也阻止旧请求覆盖新结果；
- `context`：阻止切换连接、Schema 或重置工作区后的旧响应回填。

这是“取消 + 最新请求优先 + 上下文隔离”的组合，而不是重复代码。`api()` 已把 signal 传给 fetch，见 `apps/web/src/api.ts:11-15`；旧请求的异常和 `finally` 又受请求序号约束，因此正常取消不会弹成用户错误。

客户端 abort 不应被表述为“数据库工作一定已停止”。本项目服务端 `Catalog` 还会合并相同未命中请求，并只在最后一个等待者离开时中止底层加载，见 `apps/server/src/db/metadata/catalog.ts:42-75`。

暂不需要引入 VueUse、TanStack Query 或新状态库。若未来重构 watcher，可采用 Vue 自带清理 API，但应保留序号和上下文守卫。

## 六、中文 IME composition

### 来源明确说明

- Vue 官方明确说明：中文、日文、韩文等 IME 组合期间，`v-model` 不会更新；若确需响应组合中间值，才改用自行监听的 `input` 和 `value` 绑定。[Vue Form Input Bindings](https://vuejs.org/guide/essentials/forms.html#basic-usage)
- `compositionstart` 表示 IME 开始组合，`compositionend` 表示组合完成或取消。[MDN compositionstart](https://developer.mozilla.org/en-US/docs/Web/API/Element/compositionstart_event) · [MDN compositionend](https://developer.mozilla.org/en-US/docs/Web/API/Element/compositionend_event)
- `KeyboardEvent.isComposing` 可判断键盘事件是否发生在组合会话内。[MDN KeyboardEvent.isComposing](https://developer.mozilla.org/en-US/docs/Web/API/KeyboardEvent/isComposing)

### 项目评估与建议

当前 `v-model="search"` 已能避免拼音中间态触发 `watch(search)`，无需额外实现一套 composition 状态机，也不建议为了在组合中搜索而绕过它。

必须补回归验证：

1. 拼音组合期间不发送中间态请求；
2. `compositionend` 后只按最终文本启动一次防抖；
3. 用 Enter 确认中文候选时，不应对旧文本执行搜索；
4. 候选确认完成后，再按 Enter 仍能立即搜索；
5. 至少覆盖项目实际使用的 Chromium/Electron 中文输入法路径。

第三项不能仅凭 `v-model` 文档推断表单提交行为；若实际出现问题，再在键盘或 composition 状态中增加保护。

## 七、屏幕阅读器结果播报

### 来源明确说明

WCAG 2.2 的 4.1.3 明确把“Searching…”“18 results returned”“No results returned”列为状态消息示例，要求这类不接收焦点的信息能由辅助技术通过 role 或属性识别。[WCAG Understanding 4.1.3](https://www.w3.org/WAI/WCAG22/Understanding/status-messages.html)

W3C 的 ARIA22 推荐：

- 状态容器在消息出现前就存在；
- 使用 `role="status"`；
- 它隐含 `aria-live="polite"` 和 `aria-atomic="true"`；
- 为兼容部分环境，可显式添加 `aria-atomic="true"`；
- 不需要把焦点移到状态消息上。[W3C ARIA22](https://www.w3.org/WAI/WCAG22/Techniques/aria/ARIA22.html)

`aria-busy` 可告知辅助技术区域更新尚未完成，适合在结果区域更新期间设置，完成后再恢复为 `false`。[MDN aria-busy](https://developer.mozilla.org/en-US/docs/Web/Accessibility/ARIA/Reference/Attributes/aria-busy)

### 项目现状与建议

当前输入已有 `aria-label="搜索对象"`，这是良好基础；但加载和无结果文本没有状态角色，结果区域也没有 `aria-busy`。

建议：

- 使用独立、持续存在的 `role="status" aria-atomic="true"` 容器，不要把整个虚拟列表设为 live region；
- 仅播报最新有效请求的稳定结果，如“本次返回 20 项”或“没有匹配的表或视图”；
- 慢请求才播报“正在搜索”，避免每次击键都打断用户；
- 结果区在更新期间设置 `aria-busy="true"`，最新请求结束后恢复；
- 不为普通结果使用 `role="alert"` 或 `aria-live="assertive"`；
- 当前 API 没有返回全量总数，因此播报“本次返回/已加载 N 项”，不要把当前数组长度说成数据库中的总匹配数；
- 可给现有搜索 form 增加 `role="search"`，形成搜索地标。[MDN search input accessibility](https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements/input/search#search_form_labels_and_accessibility)

## 八、缓存

### 来源明确说明

Algolia 默认在页面会话内缓存已输入查询的结果；数据更新后应主动刷新或失效缓存，而不是让旧结果长期残留。[Algolia caching](https://www.algolia.com/doc/guides/building-search-ui/going-further/improve-performance/js#caching)

HTTP 的 `Cache-Control: no-store` 表示私有和共享缓存均不应存储响应；`private` 适用于登录后的个性化内容，但不能与 `no-store` 混用来获得另一种语义。[MDN Cache-Control](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Cache-Control)

### 项目现状与建议

项目已经具备足够的首层缓存：

- 对象列表按连接版本、连接 ID、Schema、原始搜索词和 offset 键控；
- TTL 为 5 分钟；
- 相同未命中请求会合并；
- 配置版本变化会失效；
- 手动刷新已有目录失效流程。

见 `apps/server/src/db/metadata/catalog.ts:29-83`。同时所有 `/api/` 响应都设置 `Cache-Control: no-store`，见 `apps/server/src/auth/session.ts:33-40`，因此浏览器 HTTP 缓存不是当前搜索加速手段，也不应为了搜索性能移除这一安全策略。

A→AB→A 的重复搜索虽然仍可能产生 HTTP 请求，但可直接命中服务端缓存。只有遥测证明重复查询的可见延迟仍明显时，才考虑增加小型、按标签页隔离的前端缓存；其键必须包含连接版本、Schema、精确查询和分页，并在手动刷新、结构变更和版本切换时失效。不要盲目做大小写或空白归一化，以免改变数据库搜索语义。

## 九、遥测与验收指标

Algolia 官方分析包含搜索次数、无结果率、点击率、无点击率、点击位置和网络延迟，并会把 30 秒窗口内的 as-you-type 查询聚合为逻辑搜索。[Algolia Search analytics metrics](https://www.algolia.com/doc/guides/search-analytics/concepts/metrics)

Elastic Search UI 官方建议使用 RUM 收集 fetch/XHR、用户交互、网络信息和 JavaScript 错误。[Elastic Search UI performance](https://www.elastic.co/docs/reference/search-ui/guides-analyzing-performance)

自定义阶段耗时可以使用 User Timing 的 `performance.mark()` 和 `performance.measure()`。[MDN mark](https://developer.mozilla.org/en-US/docs/Web/API/Performance/mark) · [MDN measure](https://developer.mozilla.org/en-US/docs/Web/API/Performance/measure)

### 项目建议指标

| 指标 | 目的 |
|---|---|
| 输入到下一次视觉反馈 | 验证输入回显和状态反馈是否及时；可与 INP 区分 |
| 实际防抖等待 | 验证定时器是否按预期执行，Enter/空查询是否真正绕过 |
| 请求到最新结果可见 | 分离网络、服务端和渲染成本 |
| 最后输入到最新结果可见 | 用户真实感知的端到端搜索时间，报告 P50/P95/P99 |
| 每个逻辑搜索的请求数 | 判断防抖是否减少无效请求 |
| 取消数、过期响应数、非取消错误率 | 验证最新请求优先，取消不得计为用户错误 |
| 服务端缓存命中与真实目录加载数 | 判断 A→AB→A 是否仍需前端缓存 |
| 无结果率、搜索后对象选择率 | 判断搜索是否帮助用户找到对象 |
| Enter 和空查询立即执行次数及耗时 | 验证快速路径 |
| IME 组合长度、组合后请求数及异常 | 发现中间态查询或候选 Enter 问题 |

按冷/热缓存、数据库类型、网络条件和对象规模分组。搜索词和对象名可能暴露内部业务结构，默认只记录查询长度、是否为空、结果数和耗时，不上传原始查询文本。

## 十、当前项目优先级

### P0：先补可访问性和竞态回归

- 增加持续存在的礼貌状态区域和结果区 `aria-busy`；
- 只播报最新稳定结果，避免整个列表或每次击键被播报；
- 固化 A→AB→A 乱序、连接/Schema 切换、Enter 与定时器竞争、取消不报错的测试；
- 增加中文 IME 组合及候选 Enter 的真实浏览器回归。

### P1：小范围改善交互，不重写请求层

- 空查询清除立即调用现有 `refreshObjects()`，恢复未筛选列表；
- 保留旧结果，统一“待防抖、请求中、已完成、失败”的视觉语义；
- 对慢请求显示局部加载反馈，避免快速请求闪烁；
- 复用 `objects`、`browsing`、`more`、`refreshObjects`、`listController`、`objectRequest` 和 `context`，不引入新框架；
- 将端到端搜索耗时纳入 `docs/workbench-validation.md` 的后续复测。

### P2：依据遥测再决定调参和前端缓存

- 用同一批真实任务对比 200ms 与当前 250ms；必要时测试其他值，但不预设“越低越好”；
- 若热缓存请求仍频繁闪烁，可优先优化加载指示，而非继续增加防抖；
- 只有重复精确查询的 HTTP 往返成为可见瓶颈时，才增加前端缓存；
- 修正 `docs/workbench-architecture-plan.md:50` 的“服务端搜索防抖 250 ms”表述：实际防抖位于前端 watcher，服务端提供的是缓存、请求合并和取消协作。

**总体评价：当前实现不是需要推倒重来的“朴素防抖”，其取消、乱序防护和上下文隔离已经达到较稳健水平。最高价值改进是状态反馈、无障碍、空查询快速路径和测量，而不是把 250ms 改成另一个未经验证的数字。**
