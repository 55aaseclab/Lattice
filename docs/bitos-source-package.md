# BitOS 跨实例迁移中的 Lattice 源稿包

迁移复制一份指定修订的可编辑源稿到望海，目标文稿使用目标团队的文件权限。配套工单协议位于 BitOS 工作树的 `docs/lattice-mcp-migration.md`。[BitOS #1378](https://github.com/KKparty/BitOS/issues/1378) · [现有单实例集成契约](bitos-integration.md)

## 可迁移的稿件

| 来源 | 识别依据 | 首版处理 |
| --- | --- | --- |
| 结构化原生稿 | 经 BitOS 文件绑定解析后，Lattice 记录的 `schema` 为 `lattice.business.native.v1` | 构建源稿包，目标校验后以原生编辑器打开 |
| 手写 Portal 项目 | BitOS 的服务端配置把团队和文件绑定到独立 Portal 项目，原版式依赖项目的 JS、CSS、字体、主题和素材 | 返回 `LATTICE_PORTAL_SOURCE`。由独立的可信项目安装流程完整保留源码、依赖、运行时和素材，再在目标绑定 Portal。结构化编辑转换属于另一个任务，需要逐稿核对版式和编辑能力 |
| 旧结构化记录 | `slides.document.v1` 或缺少受支持的原生模型 | 返回 `UNSUPPORTED_DOCUMENT_MODEL`，保留原记录供既有界面读取 |

`slides_read_deck` 支持按修订读取源数据与渲染投影。普通 `slides_get_artifact` 可按文件取素材或生成产物，但其中的资产 ID 可能与音频作业产物 ID 相同，授权规则也随来源而异。整包从指定修订的附加资产记录读取原始字节。现有 `slides_export` 提供 PDF/PPTX。模板创建与批量编辑走单文稿写入，公共 BitOS 工具清单没有原子导入或分块上传。相关入口见 [业务存储](../src/business/store.mjs) 和 [现有 BitOS 工具清单](../src/business/bitos-tools.mjs)。

## 与 BitOS 工单衔接

| 在哪一侧操作 | MCP 工具 | 输入和结果 |
| --- | --- | --- |
| 目标 | `slides_prepare_import` | `sourcePeer, folder, idempotencyKey` 建立临时导入工单。返回 `transferId`、两端实例、团队摘要和到期时间。只有单一可用来源映射时可省略 `sourcePeer` |
| 源 | `slides_export_package` | `fileId, expectedRevision, includeNotes?, targetPeer, transferId, idempotencyKey`。源确认后锁定所选修订并发送。结果为状态、包摘要和 `packageSha256` |
| 目标 | `slides_get_import` | `transferId`。在发起者和当前团队范围内读取摘要及待确认的 `packageSha256`。状态为 `awaiting_package`、`receiving`、`ready`、`publishing`、`published`、`failed` 或 `expired` |
| 目标 | `slides_finalize_import` | `transferId, packageSha256, idempotencyKey`。目标确认绑定到收到的包摘要，发布成功后返回新 `fileId`、目标修订和打开入口 |

MCP 返回文稿名、源修订、页数、字节数、讲稿包含状态、结果码和标识。清单正文、讲稿文本、素材字节和传输凭证留在服务之间。源 BitOS 只需连接预配置的望海 HTTPS，目标无需连接本机。目标工单绑定预配的源实例及来源团队、目标团队、目标文件夹和发起者。第一次接受签名清单时绑定这份包的摘要。目标在调用 Lattice 前持久化待用的 `fileId/resourceId`，后续请求复用绑定。BitOS 间的证书和签名字段由配套工单协议管理，覆盖 sender、audience、两侧团队、transferId、packageSha256、partDigest、method、path、nonce 和签名有效期。BitOS 到各自 Lattice 服务继续使用短时、绑定请求体和具体文稿的服务端 HMAC。

源方在固化快照前校验应用启用、文件绑定、读稿及导出权限，并对 `includeNotes: true` 校验备注权限。源方批准后按原选择重新核验。目标方创建工单和最终发布时核验目标团队、应用启用、文件夹及创建权限。含讲稿的包要求目标方具备相应写入权限，且导入后的文件权限须限制备注读取。传输期间撤销授权可以阻止尚未发出的分块和未发布的导入。既有目标副本的撤销或删除由目标文件权限处理。

## 清单和素材

`manifest.json` 使用 UTF-8 编码和 RFC 8785 JSON Canonicalization Scheme。接收端拒绝重复字段、无效 Unicode、非有限数值及超限结构。SHA-256 对收到的规范字节计算，`packageSha256` 放在签名信封和迁移收据中。清单和原始素材字节作为独立传输对象。分块携带字节范围与分块摘要，完整对象完成后再次核对总长度和 SHA-256。

| 字段 | 格式和含义 |
| --- | --- |
| `schema` | 固定 `lattice.source-package.v1` |
| `source` | `instanceId, teamId, fileId, resourceId, revision`。来源由已签名工单确认，修订为十进制字符串 |
| `template` | `templateId, adapterVersion, themeVersion, scaffoldSha256`，按该修订的源 resourceId、当前题名、`templateVars` 重新计算 |
| `deck` | `title, language, templateVars, content, manifestOverrides`，可含 `paletteId` 和 `timeline`。`content.slides` 是原生数据，保留顺序、slideId、布局、各模板槽位和停止点。模板生成的槽位提示可由目标重建 |
| `manifestOverrides` | 位于 `deck` 下。按原生模型传递 `fps` 和经过校验的结构化 `sources, references`。将有效时间轴放入 `deck.timeline`。`id, title, theme, canvas, entry, routes.main` 由目标脚手架和值重建。来源发布状态进入收据，目标默认私有。需要未知覆盖字段、额外路线或当前模型不支持的数据时返回 `UNSUPPORTED_MANIFEST` |
| `notesIncluded` | 布尔值，必须与源批准选项一致。默认 false |
| `deck.notes` | 当且仅当 `notesIncluded` 为 true 时出现，按 slideId 映射纯文本，允许空对象 |
| `assets` | 按源 `assetId` 排序。每项含 `assetId, sha256, byteLength, mimeType, rights, sourceLabel`，可含 `nativePath, notesSensitive`。素材元数据和 blob 必须与同一源修订的引用闭合 |
| `sourceState` | `locked, archived, publication`。归档稿首版返回 `DECK_ARCHIVED`。锁定稿要求按目标约束重建锁指纹，能力或权限缺失时报 `CONTENT_LOCKED` |

结构限制采用现有原生校验的 100 页、深度和节点上限。素材单件上限沿用 128 MiB，汇总与暂存额度采用目标团队和服务配额。目标按 SHA-256 去重 blob，保留每项资产的 MIME、权利和敏感标记。普通图片的引用使用资产 ID。目标在本团队的资产索引下按 `asset-${SHA256(JCS([targetResourceId,sourceAssetId]))}` 分配稳定新 ID，并改写内容中的引用。音频路径只接受运行时支持的受管相对路径，时间轴路径必须与目标稿附加素材一一对应，同一路径的冲突在发布前返回 `INVALID_ASSET_REFERENCE`。内容记录里的 URL 字段仍按原生模型验证，迁移服务不会联网取素材。

讲稿、speaker notes 以及标有 `notesSensitive` 的旁白从同一修订提取。`includeNotes: false` 时省略备注和未引用的敏感音频元数据及字节。如果时间轴或内容引用敏感素材，返回 `NOTES_REQUIRED`，由用户重新选择包含讲稿或从源稿另行编辑出可迁移版本。投影 HTML、原生代码/CSS、绝对路径、模型凭证、审计事件、源授权、作业、其产物和中间上传记录均位于包的模式之外。已正式附加的受管音频仍作为素材转移。

## 恢复、重试与隔离

1. 源在一致读视图中比对 `expectedRevision`，记录清单与 attached blob 的摘要，然后释放事务。源在传输期间保有这些 blob。准备前若已变更，返回 `REVISION_CONFLICT` 和获准查看的当前修订。恢复传输继续使用已经固化的包。
2. 目标校验来源绑定、清单和所有字节，再以源 ID、标题与变量对目标的受信模板目录复算脚手架指纹。目录缺失或不匹配时报 `TEMPLATE_MISMATCH`。脚手架哈希会随文稿 ID、标题变动。需要先在源参数下比较兼容性，再根据目标 ID 生成目标稿自己的指纹。
3. 目标重建清单、模板和素材映射，调用 `validateNative` 与 `projectNative`，同时核对所有图片和时间轴音频引用均能解析。按模板数据格式写入目标 `SlidesStore` 的当前稿和初始快照，目标修订从 `1` 开始。源修订记入收据。BitOS 负责版本历史迁移和文件归属。对于可迁移的锁定稿，目标按同一内容重建本地锁指纹。
4. 目标使用待发布引用和记录内的预留 ID 对齐两个存储。Lattice 持久化目标稿、附加资产引用和导入回执后，BitOS 在自己的事务中核对回执与当前权限，再开放文件引用。目标文稿从未发布到目录时，只有绑定该工单的服务看到暂存状态。中断后先按工单查询回执，再续跑发布。超期未完成的暂存由目标清理，有文件引用的 blob 继续按引用保留。
5. 源和目标分别在当前团队、操作与发起者范围内使用 `idempotencyKey`。目标还将预留 ID、包摘要和工单状态持久化，承载同一导入的并发或批准重试。同键同参返回原状态或收据，同键异参返回 `IDEMPOTENCY_CONFLICT`。完整素材重传校验长度和摘要后可复用已有对象。工单绑定后，包摘要必须保持一致。即使换工单，BitOS 也按来源实例、团队、稿件、源修订、备注模式和目的文件夹核对是否已发布。已发布的同包请求返回原目标文件及收据，即使目标稿之后已编辑。同来源条件下的不同包返回冲突。目标文件夹内已有同名稿件按 BitOS 新建规则处理。
6. 对跨团队、跨 peer、过期和撤销的请求按未授权处理。摘要不一致、丢失素材、模板不兼容、备注权限不足、手写项目和超限均在发布前失败。错误摘要可用于定位阶段，避免向 MCP 或常规日志写入讲稿、资源凭证或文件正文。

## 隔离样例

```sh
node docs/fixtures/bitos-source-package-smoke.mjs
```

样例使用临时目录中的两个 SQLite 文件和各自的 blob 目录。原生模板来自本仓库，稿件、图片和讲稿均为合成数据。脚本直接模拟包构造和目标提交，核对原稿、模板重绑定、去重、权限条件、重放及现有原生写入的兼容性。实际 HTTPS 传输、审批、目标发布以及望海实例的版本兼容性需要在实现后联调。
