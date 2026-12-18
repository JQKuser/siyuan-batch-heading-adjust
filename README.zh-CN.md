# 标题批量调整（siyuan-batch-heading-adjust）

### 经常整理粘贴 AI 内容，标题层级乱成一团，一个个改标题太折磨人，一键批量统一调整整篇文档所有标题。

思源笔记插件。对**当前活动文档**内的所有标题块做批量级别调整，支持两种模式、执行前预览统计、一键撤销。

## 界面预览

**1. 面板主界面（模式二：整体偏移升降级）** —— 点顶栏的 H↑↓ 图标打开面板，顶部红色大字就是「当前文档」，动手前先确认有没有选错文档。

![面板主界面](https://raw.githubusercontent.com/JQKuser/siyuan-batch-heading-adjust/main/1%E6%A8%A1%E5%BC%8F%E4%BA%8C%E4%B8%BB%E7%AA%97%E5%8F%A3.png)

**2. 执行前确认弹窗** —— 先把「文档标题块总数 / 将要变更 / 不受影响 / 触达边界被钳位」算清楚给你看，确认了才落库。

![确认弹窗](https://raw.githubusercontent.com/JQKuser/siyuan-batch-heading-adjust/main/2%E7%A1%AE%E8%AE%A4%E6%A1%86.png)

**3. 一键撤销** —— 执行完不满意，面板里点「撤销上次调整」原样退回去。

![撤销上次调整](https://raw.githubusercontent.com/JQKuser/siyuan-batch-heading-adjust/main/3%E6%92%A4%E9%94%80.png)

**4. 模式一：统一等级 · 调整前** —— 一篇文档里 H1 / H2 / H3 混杂，大纲层级乱。

![模式一调整前](https://raw.githubusercontent.com/JQKuser/siyuan-batch-heading-adjust/main/4%E6%A8%A1%E5%BC%8F%E4%B8%80%E4%BF%AE%E6%94%B9%E5%89%8D.png)

**5. 模式一：统一等级 · 调整后** —— 点一下「执行」，整篇文档标题全部统一到指定等级。

![模式一调整后](https://raw.githubusercontent.com/JQKuser/siyuan-batch-heading-adjust/main/5%E6%A8%A1%E5%BC%8F%E4%B8%80%E4%BF%AE%E6%94%B9%E5%90%8E.png)

## 功能

| 模式 | 说明 | 参数 |
| --- | --- | --- |
| 模式一：统一等级 | 文档内所有标题块统一设为同一等级 | 目标等级 H1~H6 |
| 模式二：偏移升降级 | 每个标题按步数整体升降，边界钳位 | 偏移步数 −5~+5（正数降级、负数升级） |

规则细节：

- 只处理**当前活动文档**（当前正在编辑的那一篇，不是所有打开的文档）
- 只处理**块类型为标题**的块（`type='h'`），普通段落里手写 `#` 不会被当成标题
- **只读取每个标题自身的级别**，不读取块的父子嵌套关系，不做大纲树对齐 —— 所以调整后大纲层级可能不连续，这是需求本身的设计
- 偏移模式钳位：最小 H1、最大 H6，触达边界不再变化
- 执行前弹出预览统计：总数 / 将变更 / 不受影响 / 触达边界被钳位
- 批量修改合并为**同一个事务**提交；面板保留「撤销上次调整」按钮（基于内存快照回滚）
- 面板参数（模式、等级、偏移）自动保存，下次打开沿用；执行成功后面板不自动关闭

## 使用

1. 打开要调整的文档，让它在编辑器中处于当前活动状态
2. 点击顶栏右侧的图标（H↑↓），或从 设置 → 快捷键 里给命令「标题批量调整：打开面板」绑定快捷键
3. 选择模式、填参数 → 点「执行」→ 在确认弹窗里看统计 → 点「确认调整」

## 本地安装与测试

插件目录：`data/plugins/siyuan-batch-heading-adjust`

**方式一：重新加载（推荐，无需重启）**

1. 思源 → 设置 → 集市 → 已下载 → 插件 → 找到「标题批量调整」→ 打开开关
2. 如果已经开启过，点插件列表里的「重新加载」图标即可

**方式二：命令行**

```powershell
$h = @{ 'Authorization' = 'Token <你的 API Token>' }   # 设置 → 关于 → API token
Invoke-RestMethod -Uri 'http://127.0.0.1:6806/api/petal/setPetalEnabled' -Method Post -Headers $h `
  -ContentType 'application/json' `
  -Body '{"packageName":"siyuan-batch-heading-adjust","enabled":true,"app":"desktop"}'
```

**准备测试数据**

新建一篇文档，贴入下面内容（含行内格式，用来验证格式不被破坏）：

```markdown
# 一级标题 A

正文

## 二级标题 B **加粗** 和 `code` 和 [链接](https://siyuan.com)

正文

###### 六级标题 C

正文

### 三级标题 D
```

**验证点**

1. 模式一选 H2 执行：四个标题全部变 H2，加粗/代码/链接保持原样
2. 模式二偏移 +2：H1→H3、H2→H4、H6→H6（钳位不变）、H3→H5；确认弹窗里「触达边界被钳位」应为 1
3. 模式二偏移 −2：H1→H1（钳位）、H2→H1、H3→H1、H6→H4
4. 执行后点「撤销上次调整」，标题回到执行前状态
5. 面板关闭再打开，模式与参数被记住

## 实现要点（踩坑记录）

- 思源 SQL 里标题块是 `type='h'`（**不是** `heading`），级别存在 `subtype`（`h1`~`h6`）
- **不能用** `/api/attr/setBlockAttrs` 写 `{level: n}`：它只会往块 IAL 里塞一个无效属性，标题级别不会变（已实测）
- 正确做法：`/api/block/getBlockDOM` 取块 DOM → 改写开标签的 `data-subtype` 与 `class` → `/api/transactions` 提交 `action:"update"`
- `/api/transactions` 的 `reqId` **必填且必须是数字**，否则报 `Field [reqId] is required` / `should be of type [Number]`
- 一次 `transactions` 里放多个 `doOperations`，多个标题会在一个事务里改完，编辑器只刷新一次
- 因为走的是内核事务（不是编辑器前端的 undo 栈），思源原生 Ctrl+Z 不一定能撤回，所以插件自己存了 DOM 快照做「撤销上次调整」

## 打包

插件目录已经是可直接使用的标准结构：

```
siyuan-batch-heading-adjust/
├── index.js              # 主逻辑（CommonJS + require("siyuan")，无需构建）
├── plugin.json           # 插件清单
├── icon.png              # 图标
├── 1模式二主窗口.png ...   # 界面截图（README 引用）
├── i18n/
│   ├── zh_CN.json
│   └── en_US.json
├── README.md
└── README.zh-CN.md
```

做成 zip（zip 内第一层必须是插件文件夹本身）：

```powershell
Compress-Archive -Path 'data\plugins\siyuan-batch-heading-adjust' `
  -DestinationPath 'data\plugins\siyuan-batch-heading-adjust.zip' -Force
```

## 已知限制

- 只支持「当前活动文档」，不支持批量处理多个文档或选中块范围
- 「撤销上次调整」只保留最近一次，且只在本次思源运行期间有效（快照存在内存里）
- 超大文档（数百个标题）会因为逐块取 DOM 而稍慢，已按每批 10 个并发
- 标题级别调整不影响块的属性和块内行内格式，但调整后大纲层级可能不连续（设计如此）

## License

MIT
