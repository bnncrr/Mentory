export const renderingFixtures = [
  {
    id: 'bare-power',
    title: '正文里独立的带括号数值幂',
    mathCount: 3,
    source: String.raw`系数 3（也就是 9^{1/2}）从哪里来？再比较 x^{-2} 和 **8^{1/3}**。`,
  },
  {
    id: 'bare-power-literals',
    title: '链接、代码、转义及普通插入符保留原文',
    mathCount: 0,
    source: '请保留 8\\^{1/3}、x^2、var^{2}、y^{word}。\n\n[用 8^{1/3} 打开](https://example.org/test) 和 https://example.org/?q=8^{1/3}。\n\n行内代码 `8^{1/3}`。\n\n```text\n8^{1/3}\n```',
  },
  {
    id: 'cjk-strong-boundaries',
    title: '中文引号、英文缩写与公式加粗',
    mathCount: 1,
    strongCount: 4,
    source: String.raw`先**考虑「近似」**再用**（API v2）**计算。也看**“例外”**是否成立。用**\(x_i^2\)**表示结果。`,
  },
  {
    id: 'cjk-strong-literals',
    title: '保留转义星号、代码与未配对标记',
    mathCount: 0,
    strongCount: 1,
    source: "用**`2 ** 3`**求幂。\\*\\*原文\\*\\* 与未配对的 **开头保留。\n\n```python\npower = 2 ** 3\nraw = '$x$'\n```",
  },
  {
    id: 'cjk-strong-streaming',
    title: '流式加粗接续未完成的公式',
    mathCount: 0,
    strongCount: 1,
    pendingCount: 1,
    streaming: true,
    source: String.raw`比较**「定义」**和下式：\(\frac{a}{`,
  },
  {
    "id": "four-delimiters",
    "title": "四种数学分隔符",
    "mathCount": 4,
    "source": "行内条件概率：\\(P(A\\mid B)=\\frac{P(A\\cap B)}{P(B)}\\)。第二个写法：$x_i^2+\\alpha$。\n\n块公式：\n$$\\sum_{i=1}^{n}x_i=\\frac{n(n+1)}{2}$$\n\n另一种块公式：\n\\[\\int_0^1 x^2\\,dx=\\frac13\\]"
  },
  {
    "id": "markdown-backslashes",
    "title": "反斜杠、下标与 Markdown 同时存在",
    "mathCount": 3,
    "source": "**先说明**：公式里的下标不应该变成斜体：\\(x_i=x_{i-1}+\\frac{1}{n}\\)。\n\n1. 学生先尝试。\n2. 再写 $a_b+c_d$，并核对每个符号。\n\n> 公式里的 \\(\\text{条件}\\) 应显示正常中文。"
  },
  {
    "id": "currency-code",
    "title": "货币与代码里的 $ 不应触发数学",
    "mathCount": 0,
    "source": "这本书价格 $5，另一本价格 $10。范围 $5-$10。还可以写 USD 5 或转义的 \\$20。\n\n行内代码：`const price = \"$5\"; const math = \"\\\\(x_i\\\\)\";`\n\n```python\n# 保留缩进、美元符号与反斜杠\nprice = \"$5\"\nformula = r\"\\(x_i^2\\)\"\nif price:\n    print(\"你好，学习者\", price)\n```"
  },
  {
    "id": "javascript-code",
    "title": "JavaScript 高亮、复制与超长行",
    "mathCount": 1,
    "source": "先看公式 \\(v=at\\)，再看代码。\n\n```javascript\nconst label = \"中文注释和字符串\";\nfunction answer(input) {\n    const result = input.map((value) => value ** 2);\n    return result.filter((value) => value > 0);\n}\nconst longLine = \"保留长行，不截断也不破坏缩进。保留长行，不截断也不破坏缩进。保留长行，不截断也不破坏缩进。保留长行，不截断也不破坏缩进。保留长行，不截断也不破坏缩进。保留长行，不截断也不破坏缩进。保留长行，不截断也不破坏缩进。保留长行，不截断也不破坏缩进。保留长行，不截断也不破坏缩进。保留长行，不截断也不破坏缩进。保留长行，不截断也不破坏缩进。保留长行，不截断也不破坏缩进。保留长行，不截断也不破坏缩进。保留长行，不截断也不破坏缩进。\";\nconsole.log(answer([1, 2, 3]), label, longLine);\n```"
  },
  {
    "id": "partial-round",
    "title": "流式半截 \\( …",
    "mathCount": 1,
    "pendingCount": 1,
    "streaming": true,
    "source": "已经完成：\\(x=2\\)。接着推导：\\(\\frac{a_1}{"
  },
  {
    "id": "partial-square",
    "title": "流式半截 \\[ …",
    "mathCount": 0,
    "pendingCount": 1,
    "streaming": true,
    "source": "我们把积分展开：\n\\[\\int_0^1 x^2"
  },
  {
    "id": "partial-double-dollar",
    "title": "流式半截 $$ …",
    "mathCount": 0,
    "pendingCount": 1,
    "streaming": true,
    "source": "下一步是：\n$$\\frac{1}{n}\\sum_{i=1}"
  },
  {
    "id": "partial-single-dollar",
    "title": "流式半截 $ … 与货币并存",
    "mathCount": 0,
    "pendingCount": 1,
    "streaming": true,
    "source": "预算是 $5，公式在这里：$x_i^"
  },
  {
    "id": "indented-code",
    "title": "缩进代码也保护数学原文",
    "mathCount": 0,
    "source": "    const formula = \"\\(x_i\\)\";\n    const value = \"$5 and $10\";\n"
  },
  {
    "id": "table-math",
    "title": "Markdown 表格与公式",
    "mathCount": 3,
    "source": "| 记号 | 含义 |\n| --- | --- |\n| $P(A)$ | 事件概率 |\n| \\(E[X]\\) | 期望 |\n| $\\sigma^2$ | 方差 |"
  },
  {
    "id": "nested-fraction",
    "title": "多层分式与伸缩括号",
    "mathCount": 1,
    "source": "\\[\\left(1+\\frac{1}{1+\\frac{1}{1+\\frac{1}{x}}}\\right)^2=\\frac{(3x+2)^2}{(2x+1)^2}\\]"
  },
  {
    "id": "cases-matrix",
    "title": "分段函数与矩阵",
    "mathCount": 1,
    "source": "\\[ f(x)=\\begin{cases}x^2 & x\\ge 0\\\\-x & x<0\\end{cases},\\qquad A=\\begin{pmatrix}1&2\\\\3&4\\end{pmatrix}\\]"
  },
  {
    "id": "bare-environments",
    "title": "模型常见独立 align 与 equation 环境",
    "mathCount": 2,
    "source": "下面不额外套美元符号：\n\n\\begin{align}\ny&=x^2+2x+1\\\\\n &=(x+1)^2\n\\end{align}\n\n\\begin{equation}E[X]=\\sum_i x_i p_i\\end{equation}"
  },
  {
    "id": "wrapped-aligned",
    "title": "合法定界内的跨行 aligned",
    "mathCount": 1,
    "source": "$$\\begin{aligned}\nP(A\\mid B)&=\\frac{P(A\\cap B)}{P(B)}\\\\\n&=\\frac{0.2}{0.5}=0.4\n\\end{aligned}$$"
  },
  {
    "id": "long-formula",
    "title": "长公式在自己的区域内滚动",
    "mathCount": 1,
    "source": "长公式：\\(a_{1}+a_{2}+a_{3}+a_{4}+a_{5}+a_{6}+a_{7}+a_{8}+a_{9}+a_{10}+a_{11}+a_{12}+a_{13}+a_{14}+a_{15}+a_{16}+a_{17}+a_{18}+a_{19}+a_{20}+a_{21}+a_{22}+a_{23}+a_{24}+a_{25}+a_{26}+a_{27}+a_{28}+a_{29}+a_{30}+a_{31}+a_{32}+a_{33}+a_{34}+a_{35}+a_{36}+a_{37}+a_{38}+a_{39}+a_{40}+a_{41}+a_{42}+a_{43}+a_{44}+a_{45}+a_{46}+a_{47}+a_{48}+a_{49}+a_{50}+a_{51}+a_{52}+a_{53}+a_{54}+a_{55}+a_{56}+a_{57}+a_{58}+a_{59}+a_{60}+a_{61}+a_{62}+a_{63}+a_{64}+a_{65}+a_{66}+a_{67}+a_{68}+a_{69}+a_{70}+a_{71}+a_{72}+a_{73}+a_{74}+a_{75}+a_{76}+a_{77}+a_{78}+a_{79}+a_{80}+a_{81}+a_{82}+a_{83}+a_{84}+a_{85}+a_{86}+a_{87}+a_{88}+a_{89}\\)。后面的解释仍应完整可读。"
  },
  {
    "id": "invalid-math",
    "title": "无效公式有明确反馈并保留原式",
    "mathCount": 0,
    "invalidCount": 1,
    "source": "错误输入：\\(\\frac{1}\\)。可以点“查看原式”，再请老师修正。"
  },
  {
    "id": "partial-environment",
    "title": "流式半截数学环境",
    "mathCount": 0,
    "pendingCount": 1,
    "streaming": true,
    "source": "接下来继续：\\begin{align}a&=b+c\\\\"
  },
  {
    "id": "partial-code",
    "title": "流式未闭合代码块保持代码语义",
    "mathCount": 0,
    "codes": 1,
    "streaming": true,
    "source": "```typescript\ninterface Attempt {\n    answer: string;\n    formula: \"\\\\(x_i\\\\)\";\n"
  },
  {
    "id": "code-typescript",
    "title": "typescript 代码",
    "mathCount": 0,
    "codes": 1,
    "source": "```typescript\ninterface Student {\n    name: string;\n    completed: boolean;\n}\nconst student: Student = { name: \"小林\", completed: false };\n```"
  },
  {
    "id": "code-html",
    "title": "html 代码",
    "mathCount": 0,
    "codes": 1,
    "source": "```html\n<section class=\"lesson\">\n    <h2>条件概率</h2>\n    <p>这里的 HTML 只作为示例代码显示。</p>\n</section>\n```"
  },
  {
    "id": "code-css",
    "title": "css 代码",
    "mathCount": 0,
    "codes": 1,
    "source": "```css\n.lesson {\n    color: #2c7964;\n    display: grid;\n    grid-template-columns: 1fr 1fr;\n}\n```"
  },
  {
    "id": "code-sql",
    "title": "sql 代码",
    "mathCount": 0,
    "codes": 1,
    "source": "```sql\nSELECT course, COUNT(*) AS attempts\nFROM learning_records\nWHERE completed = TRUE\nGROUP BY course;\n```"
  },
  {
    "id": "code-bash",
    "title": "bash 代码",
    "mathCount": 0,
    "codes": 1,
    "source": "```bash\n#!/usr/bin/env bash\nlesson=\"概率统计\"\nprintf \"%s\\n\" \"$lesson\"\nfor n in 1 2 3; do\n    echo \"第 $n 次尝试\"\ndone\n```"
  },
  {
    "id": "code-json",
    "title": "json 代码",
    "mathCount": 0,
    "codes": 1,
    "source": "```json\n{\n    \"course\": \"概率统计\",\n    \"pace\": \"一步一步\",\n    \"attempts\": [1, 2, 3],\n    \"confirmed\": false\n}\n```"
  },
  {
    "id": "code-text",
    "title": "text 代码",
    "mathCount": 0,
    "codes": 1,
    "source": "```text\n这是普通文本。\n    保留这一行的四个空格。\nLaTeX source stays code: \\(x_i\\), $5 and $10.\n```"
  },
  {
    "id": "code-unknown-lesson-language",
    "title": "unknown-lesson-language 代码",
    "mathCount": 0,
    "codes": 1,
    "source": "```unknown-lesson-language\nBEGIN 学习\n    STEP 1 -> \"先尝试\"\n    LATEX \"\\(x_i\\)\"\nEND\n```"
  }
];
