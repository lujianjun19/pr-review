# pr-review

一个面向 GitHub Copilot、VS Code Agent、Copilot CLI、Claude、pi 等 Agent Skills 宿主的 Azure DevOps Pull Request 审查技能。

本项目把**可确定的审查工作下沉到代码**，让 Agent 只负责语义判断：

- 固定 Azure DevOps PR iteration 和 commit SHA，并在可用时保存 policy/PR-status 信号（status 只取每个检查的最新状态）
- 识别、筛选、排序和分批变更文件；多目标重复生成文件只审一个代表
- git 输出不受用户 git 配置影响（颜色、diff 前缀、textconv、外部 diff）；是否二进制只按内容判断，PR 无法用 `.gitattributes` 把源码标成 binary 来躲过审查
- 大型 JSON 变更（如生成的 OpenAPI 文档）以忽略键顺序的结构摘要代替行级 diff；未填写的 PR 描述模板会被标出，不再重复进每个 payload
- 生成带真实源文件行号的 diff payload，并附上变更意图（标题、描述、关联 Work Item；分支审查用 commit message；`--intent-file` 可附加需求或验收标准文件）
- 从 **base revision** 读取规则和仓库指引（`AGENTS.md`、`CLAUDE.md`、`REVIEW.md`、Copilot instructions），PR 无法改写自己的审查规则
- 给出建议的风险档位（0/1/2 名人工审批人），仅作建议
- 识别早先 prr 发布的 thread，带上作者回复，并检查其证据在新 revision 是否仍存在（文件改名后跟随到新路径）
- 对同一 revision 重新 `prepare` 时，只有审查输入（变更文件集合、意图、规则、指引、深度）完全未变才续用上一轮结果；否则说明变化的部分并丢弃先前的 verdict 和 claim 核对（`--keep-unchanged` 保留自身 diff 未变的 verdict）
- 从 source revision 验证 finding 的证据；阻塞级 finding 必须经过独立反驳性复核（challenge）；反驳必须引用可校验的代码，受保护主题的反驳只降为 Open Question
- 每个 payload 列出其他批次的变更文件，`prr diff` 查看任一变更，`--rev base` 读取或搜索变更前的代码；读取按行数和字符数双重限额，搜索结果中的长行围绕命中位置显示，`--column` 可从任意列继续读，搜索失败（如正则无效）直接报错，不会显示成“无匹配”
- 逐条核对 PR 描述中的具体陈述（claim，如“X 已防护”“Y 行为不变”）：引用必须出自 `intent.md`，成立须引用代码，部分成立或不成立须对应 finding 或待确认问题；未核对完 finalize 会阻断
- 按路径阈值和 Low 上限抑制 finding；区分本次引入与既有（pre-existing）问题
- 检查文件覆盖率、去重候选（含同一次运行中落在相同行的 finding）和评论位置，证据可跨空行定位，生成 `result.json`（计数和建议 verdict）；verdict 只对记录时的那份 diff 有效；working tree 审查在 `prepare` 时捕获一次私有快照（不改动用户的 index 和对象库），之后的读取、搜索和证据校验都基于该快照，快照后的修改由 finalize 列出，不会混入本次审查
- 生成 Markdown、JSON、SARIF
- `prr exec --record` 运行验证命令时去掉环境中的凭据变量，超时会结束整个进程树，并记录是否在被审 revision 上运行；`--at source` 在临时 worktree 中按被审 revision 运行
- 在用户明确授权后幂等发布 inline comments（跨 iteration 也不重复），并可关闭早先 prr 的 thread；发布前检查 PR 是否已有更新的 iteration 或已关闭（检查无法完成时会重试，仍失败则停止发布），任一评论发布失败时以非零退出并暂缓 summary；`--resolve` 在本次仍报告同一缺陷或证据仍在时保持 thread 打开

## 支持的审查范围

```text
prr prepare <pr-url|pr-id>       Azure DevOps Pull Request
prr prepare --branch <base>     当前分支与 base 的 merge-base
prr prepare --working-tree      当前未提交和未跟踪变更
```

只有 Azure DevOps PR scope 支持发布评论；branch 和 working-tree scope 只生成审查报告。

## 要求

- Node.js 18+
- Git
- Azure DevOps 凭据：优先使用 `AZURE_DEVOPS_EXT_PAT`，否则使用 `az login`
- 在被审查仓库的 clone 内运行；只拉取固定的两个提交（浅 clone 保持浅，完整 clone 保持完整），不改动工作区

运行时不依赖 `node_modules`。已构建的 `bin/prr.mjs` 是可直接分发的单文件入口。

## 使用

```bash
node bin/prr.mjs prepare <pr-url-or-id>
node bin/prr.mjs prepare <pr-url-or-id> --depth deep    # quick | standard（默认）| deep
node bin/prr.mjs prepare --branch main
node bin/prr.mjs prepare --working-tree
node bin/prr.mjs prepare --branch main --intent-file requirements.md   # 按需求文件审查
node bin/prr.mjs prepare --working-tree --keep-unchanged   # 续审时保留自身 diff 未变的 verdict
node bin/prr.mjs context --path src/example.ts --start 40
node bin/prr.mjs context --path src/example.ts --rev base   # 变更前的版本
node bin/prr.mjs context --path dist/bundle.js --start 1 --column 8001   # 长行从指定列继续读
node bin/prr.mjs diff --path src/other.ts                    # 其他批次的变更文件
node bin/prr.mjs grep createOrder --files-only
node bin/prr.mjs rules check src/example.ts
node bin/prr.mjs note --file findings.json
node bin/prr.mjs note --batch 2 --all-clean --except src/app.ts=findings
node bin/prr.mjs exec --record --timeout 300 --at source -- npm test   # 在被审 revision 上运行
node bin/prr.mjs finalize
node bin/prr.mjs finalize --format sarif > findings.sarif
node bin/prr.mjs finalize --format result
node bin/prr.mjs post --dry-run
node bin/prr.mjs post --resolve 1234 --resolution fixed --dry-run
node bin/prr.mjs post --retract <finding-id> --dry-run
node bin/prr.mjs post --update-summary --summary corrected.md --dry-run
```

审查状态默认保存在用户缓存目录，不写入被审仓库。后续命令只会自动选择当前 git 仓库对应的 run；
在仓库外运行时必须显式传入 `--dir`，不会回退到其他仓库最近的 run。Azure DevOps policy/status
证据写入 `policies.json`/`builds.json`，验证命令写入 `validations.jsonl`：

```text
${XDG_CACHE_HOME:-~/.cache}/pr-review/<run-key>/
```

## 安装为 Agent Skill

项目级位置：

```text
.github/skills/pr-review/
.claude/skills/pr-review/
.agents/skills/pr-review/
```

个人级位置：

```text
~/.copilot/skills/pr-review/
~/.agents/skills/pr-review/
~/.pi/agent/skills/pr-review/
```

将整个仓库目录复制或链接到目标 skill 目录即可。

## 项目规则

可以在被审仓库中使用 `.pr-review/rules.json` 配置路径规则，也可以通过 `--rule` 指定规则文件。
规则优先级为：显式规则文件、项目规则、用户规则、内置规则。

```json
{
  "rules": [
    {
      "path": "src/api/**",
      "rule": "Every endpoint validates its input at the boundary."
    }
  ],
  "exclude": ["**/__fixtures__/**"]
}
```

可选字段：规则条目上的 `minSeverity` 会抑制匹配路径上低于该级别的 finding（条目可以只写阈值）；
`maxLowFindings` 限制一次审查发布的 Low 数量；`alwaysHuman` 列出总是至少需要一名人工审批的路径；
`riskPaths` 提高项目认为关键的目录的审查优先级。本工具与具体业务无关：内置风险信号只包含技术类别（安全、
契约、并发、状态），任何业务相关的优先级都由被审项目在自己的规则文件中声明。同一 label 的多个条目只计一次；
glob 区分大小写。

```json
{
  "rules": [{ "path": "scripts/**", "minSeverity": "high" }],
  "maxLowFindings": 5,
  "alwaysHuman": ["infra/**", "**/auth/**"],
  "riskPaths": [
    { "path": "src/core/**", "weight": 3, "label": "core-logic" }
  ]
}
```

审查时项目规则从 base revision 读取：对规则文件的修改要合并后才生效；如果被审变更修改了规则或指引文件，
`prepare` 会给出警告。`prr rules check <path>` 默认读工作区，`--rev <ref>` 读指定 revision。glob 用 `/`
分隔目录；写成反斜杠的模式匹配不到任何文件，`prepare` 和 `rules check` 会给出警告。

## 审查深度

| 深度 | 批次 | 先做风险计划 | 需要独立复核的 finding | Low |
|---|---|---|---|---|
| `quick` | 大 | 仅超大变更 | 无 | 抑制 |
| `standard` | 默认 | ≥ 50 行变更 | Critical、High、Medium | 报告 |
| `deep` | 小 | 总是 | 全部 | 报告 |

## Finding、复核和既有问题

Finding 可以带 `rationale`（为什么报）和 `preExisting: true`（不是本次变更引入）。独立复核、重复标记和
严重级别修正都按 id 记录：

```json
{
  "challenges": [
    { "id": "<id>", "outcome": "confirmed", "detail": "检查了什么", "by": "subagent" },
    { "id": "<id>", "outcome": "refuted", "detail": "为什么不成立", "evidence": "反驳它的代码", "path": "src/a.ts" }
  ],
  "duplicates": [{ "id": "<id>", "thread": 1234 }],
  "reclassify": [{ "id": "<id>", "severity": "medium" }]
}
```

`refuted` 必须在 `evidence` 中逐字引用 source revision 里反驳该结论的代码（`path` 默认为 finding 所在文件，
陈述的意图可用 `"path": "intent.md"`），且不能照抄 finding 自己的 evidence；校验通过后撤回该 finding，
并在报告的“Retracted by independent challenge”一节列出，不会静默消失。内存安全、并发、声明一致性、
行为或兼容性变化、未使用参数这类受保护主题的 refutation 一律按 `uncertain` 处理。
`uncertain` 会在 finalize 时转入 Open Questions。既有问题单独成节，
不影响 verdict，只有加 `--include-pre-existing` 才会发布。每条发布的评论末尾带 `prr finding <id>`，
后续审查据此识别自己的 thread；发布的 Summary 末尾带生成的 `prr result:` 行，便于流水线解析。

## 描述中的陈述（claims）

作者的描述按条核对，而不是整体对照。只要作者写了描述或 commit message，standard 和 deep 深度下
finalize 会阻断，直到每条具体陈述都有结论（`--since` 复审不阻断）：

```json
{
  "claims": [
    { "quote": "negative zero is guarded", "status": "partial", "detail": "行数据未处理", "finding": "<id>" },
    { "quote": "Totals use two decimals", "status": "holds", "detail": "已核对", "evidence": "return roundTo(value, 2);", "path": "src/format.ts" }
  ]
}
```

`quote` 必须出现在 `intent.md` 中；`evidence` 必须在 source revision 的 `path` 里存在。`partial` 或
`contradicted` 必须带 `finding` id 或 `question`；`unverifiable` 作为验证缺口写进 Summary。描述没有可核对的
陈述时记录 `{"noClaims": "原因"}`。`finalize --render` 会列出核对过的陈述，`result.json` 带有各状态计数。
本次变更声称已修复的问题，残留部分不算既有问题。

## 纠错和撤回

逐字证据验证只能证明代码存在，不能证明 reviewer 对代码的判断正确。Finding 被确认错误时：

1. 用 `prr note --file retract.json` 把它标记为终态，其中 JSON 为
   `{ "retract": ["finding-id"] }`。
2. 在用户明确批准后，执行 `prr post --retract <finding-id>`；工具会幂等回复更正并关闭已发布 thread。
3. 重新生成 Summary，执行 `prr post --update-summary --summary corrected.md`，避免顶层统计和 verdict 过期。

如果 finding 声称第三方依赖的 API 不存在、无效或必然抛错，必须提供 `verification` 字段；验证方式只能是
`runtime`、`test-run` 或 `declaration`。只有文本 grep 的 finding 会被 `prr note` 拒绝。

## 开发

```bash
npm install
npm test
npm run typecheck
npm run build
```

每次修改 `src/` 后都要重新构建并提交 `bin/prr.mjs`。

### 审查质量评测

`eval/cases/` 是若干埋了已知缺陷的小型合成变更。`prr eval setup <case> <dir>` 把一个 case 生成 git 仓库
（`main` 为 base，`feature` 为变更），用本 skill 正常审查后，`prr eval score --truth <case.json>` 把已
finalize 的 run 与已知缺陷比对，给出 precision、recall、F1，以及每个漏报缺陷的去向（没找到、被 challenge
反驳、转入 Open Questions、被阈值抑制等）。多个 run 可用 manifest 汇总为 micro 平均。评分是确定性的，
不调用模型；详见 `eval/README.md`。

**每次提交前必须运行公开安全检查**，确认没有泄露凭据、个人信息或公司信息：

```bash
git config core.hooksPath .githooks      # 每个 clone 启用一次 pre-commit hook
npm run check:public                     # 扫描整个工作区
npm run precommit:check                  # 扫描已暂存、即将提交的内容（hook 自动执行）
```

内置规则检查 token、私钥、连接串密码、个人本地路径、真实邮箱、非示例的 Azure DevOps 组织名和 GUID。
公司、项目、客户和人名放在仓库之外的 `~/.config/pr-review/private-terms.txt`（每行一个词或 `/正则/`），
**绝不能提交到仓库**。测试中必须保留的示例值可在同一行加 `public-safety: allow` 注释；不要用它放行真实数据，
也不要用 `--no-verify` 绕过 hook。

## 设计原则

1. 机器判断交给代码，语义判断交给宿主 Agent。
2. 证据不足时进入 Open Questions，不降低严重度伪装成确认 finding。
3. 不把私有组织、仓库、PR URL、客户名称、真实人名、本地路径或凭据写入公开文档和测试；提交前运行 `npm run check:public`。
4. P5 headless model driver 不属于当前项目范围。
