import type { SkillItem } from '../../shared/types.js';

const NOW = '2026-12-27T00:00:00.000Z';

export const BUILTIN_SKILLS: SkillItem[] = [
  {
    id: 'spec-driven-architect',
    name: '契约先行与规格拆解 (OpenSpec)',
    description:
      '先冻结数据模型、接口签名与异常边界再动手写实现代码，杜绝需求蔓延与隐式假设，适合新功能开发与跨模块改造。',
    category: 'architecture',
    tags: ['openspec', 'architecture', 'contracts', 'planning'],
    phases: ['planning', 'execution', 'acceptance'],
    source: 'builtin',
    enabled: true,
    updatedAt: NOW,
    content: `## 契约先行与规格拆解规程 (Spec-Driven Engineering)

1. **接口与类型先行**：在编写业务实现之前，先定义并冻结核心数据结构、函数/API 输入输出签名与错误返回格式（如 TypeScript interface/Zod schema、Go struct/interface、OpenAPI/Protobuf）。
2. **显式边界与不变量**：明确标注空值、越界输入、并发竞争与外部依赖失败时的确定性行为，禁止依赖未声明的隐式全局状态。
3. **严控范围蔓延 (Zero Scope Creep)**：仅实现当前目标与契约明确要求的能力，不擅自顺手改写无关模块格式或引入未被要求的重型依赖。
4. **可追溯验收**：每个步骤的验收标准必须能直接映射回契约中的具体行为或断言。`,
  },
  {
    id: 'tdd-red-green-refactor',
    name: 'TDD 红绿重构与实证测试闭环',
    description:
      '要求核心逻辑必须配套自动化单元测试或集成断言，覆盖正常路径、边界输入与异常分支，以真实测试退出码 0 作为交付铁律。',
    category: 'testing',
    tags: ['tdd', 'unit-test', 'verification', 'regression'],
    phases: ['planning', 'execution', 'acceptance'],
    source: 'builtin',
    enabled: true,
    updatedAt: NOW,
    content: `## TDD 测试驱动与实证校验规程

1. **无实测不宣称完成**：任何核心逻辑新增或修改，必须编写或更新对应的自动化测试，并在工作区真实运行测试命令确认退出码为 0。
2. **三类必测场景**：
   - 正常主路径 (Happy Path)
   - 边界条件 (空集合、零值、超长字符串、并发/重入边界)
   - 错误与拒绝路径 (非法参数、权限不足、下游失败降级)
3. **禁止假测试 (No Tautological Mocks)**：测试必须验证真实业务计算与状态变更，禁止过度 Mock 导致测试只验证了 Mock 自身的返回值。
4. **先看失败再看通过**：修复缺陷时，测试应当在修复前可复现失败、修复后稳定通过。`,
  },
  {
    id: 'systematic-root-cause-debug',
    name: '系统化根因定位与防御式修复',
    description:
      '针对报错、故障与疑难 Bug：先稳定复现并追踪完整调用链与数据流，定位真正根因后实施最小修复，严禁盲目 try/catch 吞异常。',
    category: 'debugging',
    tags: ['debugging', 'root-cause', 'bugfix', 'reliability'],
    phases: ['planning', 'execution', 'acceptance'],
    source: 'builtin',
    enabled: true,
    updatedAt: NOW,
    content: `## 系统化根因调试规程 (Systematic Root-Cause Debugging)

1. **复现与证据收集**：完整阅读错误堆栈、退出码与日志上下文，定位触发问题的精确输入与代码行，禁止在未读懂根因前盲目猜测修改。
2. **逆向数据流追踪**：从报错点向上游追溯非法值或异常状态的最初产生位置；在源头拦截和修正，而不是在下游崩溃点打补丁。
3. **严禁掩盖症状**：绝不允许通过空 catch 块吞掉异常、盲目放宽类型为 any 或删除失败断言来“让报错消失”。
4. **同类隐患排查与回归锁定**：修复该处根因后，检索同模块是否存在相同模式的脆弱代码一并加固，并补充回归测试防止复发。`,
  },
  {
    id: 'security-owasp-hardening',
    name: 'OWASP 安全加固与注入防御',
    description:
      '覆盖命令注入、SQL 注入、路径穿越、SSRF/XSS、密钥防泄漏与越权校验，适合涉及外部输入、Shell 调用、文件读写与鉴权的任务。',
    category: 'security',
    tags: ['security', 'owasp', 'injection', 'auth'],
    phases: ['execution', 'acceptance'],
    source: 'builtin',
    enabled: true,
    updatedAt: NOW,
    content: `## OWASP 工程安全加固清单

1. **命令与代码注入防御**：执行外部程序优先使用参数数组（如 Node spawn(bin, args) 且不开启 shell: true），严禁将未校验的用户输入直接拼接到 Shell 命令、eval 或模板执行器中。
2. **路径穿越防护**：处理用户可控路径时必须经过 path.resolve 归一化并校验其位于允许的根目录前缀之下，拒绝 .. 越界读写。
3. **数据查询与输出转义**：数据库访问一律使用参数化查询/预编译语句；Web 渲染严格转义不可信富文本。
4. **敏感凭据零泄漏**：禁止在源码、日志输出或前端响应中硬编码或回显明文 API Key、私钥、密码与会话 Token（返回前端时必须脱敏）。
5. **入口参数强校验**：所有外部 API 入参必须经过 Schema 强类型与长度上下界校验。`,
  },
  {
    id: 'clean-refactor-blast-radius',
    name: '最小爆炸半径重构与兼容演进',
    description:
      '在重构或清理技术债时追踪全量调用方影响面，保持对外接口向后兼容，分步原子化推进，确保每一步编译与现有测试零破坏。',
    category: 'refactoring',
    tags: ['refactoring', 'backward-compatible', 'clean-code'],
    phases: ['planning', 'execution', 'acceptance'],
    source: 'builtin',
    enabled: true,
    updatedAt: NOW,
    content: `## 最小爆炸半径重构规程

1. **先扫调用链再动刀**：修改任何导出函数、类或配置字段前，先全库检索所有引用点（Callers & Importers），评估完整影响面。
2. **保持行为等价与兼容**：非需求明确要求破坏性变更时，保留对外公开 API 签名与返回语义不变；如需迁移采用绞杀者模式（先并存过渡再替换清理）。
3. **职责单一与死代码清理**：消除超过合理复杂度的深层嵌套与重复粘贴逻辑；替换完成后彻底移除废弃的未引用死代码，不留注释掉的大段旧代码。
4. **步步可编译**：每个子步骤结束时代码库必须处于完整可编译、类型检查通过的健康状态。`,
  },
  {
    id: 'polyglot-enterprise-standards',
    name: '多语言大厂工程规约 (TS · Go · Python · Java)',
    description:
      '按工作区语言自动对齐工业界高标准编码规范（TypeScript 严格类型、Go Uber 规范、Python Google 规范、Java 阿里黄山版规约）。',
    category: 'standards',
    tags: ['typescript', 'golang', 'python', 'java', 'code-review'],
    phases: ['execution', 'acceptance'],
    source: 'builtin',
    enabled: true,
    updatedAt: NOW,
    content: `## 多语言生产级代码规范门禁

- **TypeScript / Node.js**：启用严格类型思维，禁止裸露隐式 any；异步 Promise 必须完整处理异常分支；I/O 与子进程操作必须设置超时与清理句柄（AbortSignal / clearTimeout）。
- **Go (Uber Style)**：首参传递 context.Context 控制生命周期；错误使用 fmt.Errorf("...: %w", err) 携带上下文向上包装，绝不忽略 error；每个启动的 goroutine 必须有明确的退出条件与并发安全保护。
- **Python (Google + PEP)**：公开函数具备完整 Type Hints；文件/连接一律使用 with 上下文管理器；严禁使用可变对象（list/dict）作为函数默认参数。
- **Java (Alibaba 规约)**：严格空指针防御与 Optional 合理使用；外部资源必须置于 try-with-resources；集合初始化预估容量，禁止在循环内做无界远程调用。`,
  },
  {
    id: 'api-and-data-reliability',
    name: '高可靠接口设计与数据安全演进',
    description:
      '保障后端服务与存储层生产稳健性：接口幂等、超时熔断、分页限流、消除 N+1 查询以及向后兼容的数据迁移。',
    category: 'architecture',
    tags: ['api', 'database', 'idempotency', 'performance'],
    phases: ['planning', 'execution', 'acceptance'],
    source: 'builtin',
    enabled: true,
    updatedAt: NOW,
    content: `## 高可靠接口与存储演进准则

1. **写操作幂等与并发原子性**：状态流转与落盘采用 CAS 或原子写替换（写临时文件再 rename / 事务锁），防止重复请求或并发写入损坏数据。
2. **有界资源消耗**：列表查询与内存日志缓冲必须设置明确上限（分页或环形截断）；外部网络与命令调用必须携带显式 Timeout。
3. **存储性能与迁移兼容**：避免循环内逐条查询（N+1 问题）；新增字段或结构升级需对历史持久化数据提供平滑默认值回填以保证升级零报错。`,
  },
  {
    id: 'frontend-ui-a11y-craft',
    name: '现代前端界面工艺与无障碍准则',
    description:
      '适用于 Web 界面开发与改版：统一色彩与字号层级、清晰的信息密度、完整的加载/空状态/错误反馈、键盘可访问性及移动端零溢出。',
    category: 'frontend',
    tags: ['frontend', 'react', 'css', 'accessibility', 'ux'],
    phases: ['execution', 'acceptance'],
    source: 'builtin',
    enabled: true,
    updatedAt: NOW,
    content: `## 现代前端界面与交互工艺清单

1. **克制统一的视觉层级**：使用 CSS 变量统一管理表面色、主次文字对比度（满足 WCAG AA >= 4.5:1）与主题强调色；按钮不折行、不堆砌按钮墙。
2. **状态全覆盖**：所有异步加载与提交操作必须具备明确的加载态（防重复点击）、空数据引导态与可读的错误提示，绝不让界面静默卡死。
3. **语义化与可访问性**：表单控件关联明确的 label/id，交互控件使用原生 button/select/input 并支持键盘焦点操作，尊重 prefers-reduced-motion。
4. **多尺寸响应式**：在桌面宽屏与 390px 窄屏下均保持零横向滚动溢出与清晰排版。`,
  },
  {
    id: 'pstack-poteto-playbook',
    name: 'pstack: Playbook 路由与可验证单元拆解 (Poteto Mode)',
    description:
      '源自 Cursor pstack 工程体系：先定义核心数据形态与状态机 (Architect)，通过四维吞吐量检查点把复杂大任务拆分为带依赖图的独立可验证子单元 (Sequence Verifiable Units)。',
    category: 'architecture',
    tags: ['pstack', 'poteto-mode', 'decomposition', 'verifiable-units', 'architect'],
    phases: ['planning', 'execution', 'acceptance'],
    source: 'builtin',
    enabled: true,
    updatedAt: NOW,
    content: `## pstack 可验证单元拆解与第一性架构规程 (Poteto Playbook)

1. **数据形态先行 (/architect & Foundational Thinking)**：跨函数或跨模块编码前，必须先显式命名核心数据结构、状态机与模块契约，让每份可变状态只有唯一拥有者，用强类型消除非法状态。
2. **先做减法再做加法 (Subtract Before You Add & Laziness Protocol)**：优先移除死代码与单调用方冗余包装层，用最小且直达根因的改动解决问题，拒绝过度抽象。
3. **四维吞吐量与大任务拆解检查点 (Throughput Checkpoint)**：
   - **阻塞前置项 (Blocking first steps)**：必须先落地的共享类型、基础契约或脚手架，完成后才能扇出并行。
   - **独立并行工作流 (Independent workstreams)**：修改不同文件/目录的子任务应拆分为独立工作流（可在独立 Git Worktree 中并行推进）。
   - **共享可变状态切分 (Separate Before Serializing)**：消除并发写同一文件或全局状态的耦合，无法拆分处才串行化。
   - **可验证单元序列 (Sequence Verifiable Units)**：每个拆分子单元都必须构成「已知绿灯基线 -> 单一内聚变更 -> 真实校验通过」的闭环，未绿不进下一步。`,
  },
  {
    id: 'pstack-blast-radius-proof',
    name: 'pstack: 爆炸半径实证与单一安全不变量 (Blast Radius)',
    description:
      '源自 Cursor pstack：拒绝仅凭口头推测评估风险，找出支撑本次变更不破坏下游的「单一安全不变量」，在真实运行面上给出实证级别 (Level 1-5) 与测试证据。',
    category: 'testing',
    tags: ['pstack', 'blast-radius', 'interrogate', 'prove-it-works', 'safety'],
    phases: ['planning', 'execution', 'acceptance'],
    source: 'builtin',
    enabled: true,
    updatedAt: NOW,
    content: `## pstack 爆炸半径实证与对抗式核验规程 (Blast Radius & Prove It Works)

1. **真实运行面实证 (Prove It Works)**：绝不把“编译通过”当成“功能正常”。必须在真实目标界面、CLI 入口或业务脚本上运行可观测场景并采集退出码与输出证据。
2. **提炼单一安全不变量 (The One Safety Fact)**：识别本次变更之所以不会破坏既有下游行为的核心不变量（例如“新增字段均为可选且旧持久化快照读取时有默认值回填”），并推进实证深度：
   - Level 2: 指向精确源码文件与行号
   - Level 3: 逐步推演证明故障路径不可达
   - Level 4: 编写并实跑覆盖真实实现代码的自动化断言脚本
   - Level 5: 在真实运行态服务或应用中完整复现验证
3. **穿透 Grep 盲区**：不仅检查符号直接引用方，还要核查 JSON 序列化契约、持久化文件兼容性、环境变量及跨进程协议边界。`,
  },
  {
    id: 'pstack-technical-writing',
    name: 'pstack: Diátaxis 技术写作与一分钟交付简报',
    description:
      '源自 Cursor pstack：按 Diátaxis 规范与 Google 开发者写作准则产出零套话的技术参考文档、show-me-your-work 决策轨迹表与一分钟 PR 交付简报。',
    category: 'standards',
    tags: ['pstack', 'technical-writing', 'diataxis', 'delivery-docs', 'pr-briefing'],
    phases: ['planning', 'acceptance'],
    source: 'builtin',
    enabled: true,
    updatedAt: NOW,
    content: `## pstack 技术文档与交付简报规范 (Diátaxis & Unslop)

1. **零套话与精确指代 (Unslop & Concrete Symbols)**：删掉一切修饰性空话；文档中直接写出真实的函数名、文件路径、配置项与验证命令，禁止使用模糊代词。
2. **Diátaxis 单一职责文档分离**：
   - **需求与架构说明 (Explanation)**：写明背景动机、数据形态、子任务拆分依赖图与技术取舍 (Tradeoffs)。
   - **决策轨迹 (Show Me Your Work)**：以单行结构化记录（时间、阶段、决策、原因、证据指针、结果）留存关键分叉与重试修复轨迹。
   - **技术参考与运维手册 (Reference & How-To)**：干练、完整地描述模块接口、参数结构与复现校验步骤。
3. **一分钟交付简报 (Opening a PR)**：采用 \`type(scope): subject\` 标题，依次包含 \`Why\`、\`What changed\`、\`Scope\`、\`Tradeoffs\`、\`Blast Radius\` 与 \`Verification\`。`,
  },
  {
    id: 'pstack-hillclimb-benchmark',
    name: 'pstack: 科学爬山实验与基准核验清单 (Hillclimb & Benchmark)',
    description:
      '源自 Cursor pstack：针对耗时、吞吐量或指标调优，遵循「单一机制假设 -> 单次测量 (Median of N) -> 达标保留或退步立即回滚」，并用 7 问基准核验清单防止虚假提速。',
    category: 'testing',
    tags: ['pstack', 'hillclimb', 'benchmark', 'performance', 'prove-it-works'],
    phases: ['planning', 'execution', 'acceptance'],
    source: 'builtin',
    enabled: true,
    updatedAt: NOW,
    content: `## pstack 科学爬山循环与基准测量七问规程 (Hillclimb & Benchmark Checklist)

1. **一次一假设、测量定去留 (One Change, One Measurement, Keep or Revert)**：每轮仅修改一个有架构依据的瓶颈机制（如“消除热路径重复正则编译”而非泛泛尝试），绝不叠加未经实测验证的改动；未超过噪声带或导致回归测试失败的改动立即回滚至上一绿灯检查点。
2. **冻结测量杠杆 (Freeze the Measurement Harness)**：跑分基准脚本一旦确立即视为受保护只读资产，严禁为了刷高数字篡改工作负载、跳过真实计算或吞掉错误计数。
3. **基准核验七问 (Benchmark Checklist)**：
   - **Limiter (瓶颈在哪)**：指出当前限制翻倍提升的具体物理/逻辑瓶颈（CPU、I/O、序列化、锁竞争）。
   - **Tuned & Limits (配置公平与算术上限)**：确认对比双方处于一致运行配置，且提速幅度不超过被优化部分原本占总耗时的理论上限。
   - **Did It Error & Did It Even Happen (零报错与真实做功)**：校验退出码为 0、错误计数为 0，且核心计算确实在计时区间内发生并消费了输出（谨防懒求值或未 await 的 Promise 造成虚假 0ms）。
   - **Does It Reproduce (多次采样取中位数)**：多轮采样取中位数 (Median of N) 与波动区间，低于运行波动噪声的微小差值一律判定为无显著差异。`,
  },
];
