import type {
  CaseSeverity,
  CaseSource,
  CaseStatus,
} from "../db/schema";

/**
 * Fictional e-commerce catalog used by the demo. Every product, brand and
 * query is invented; nothing here should resemble a real customer's data.
 */
export interface DemoProduct {
  id: string;
  title: string;
  category: string;
  image_url: string | null;
  price: string;
}

export interface DemoPatrolQuery {
  query: string;
  layer: "核心词" | "长尾词" | "品牌词";
}

export const DEMO_PATROL_QUERIES: DemoPatrolQuery[] = [
  { query: "无线蓝牙耳机", layer: "核心词" },
  { query: "女士羊毛大衣", layer: "核心词" },
  { query: "儿童保温杯", layer: "核心词" },
  { query: "iPhone 15 手机壳", layer: "长尾词" },
  { query: "猫粮 10kg", layer: "长尾词" },
  { query: "零结果测试词", layer: "长尾词" },
  { query: "空调 1.5匹", layer: "品牌词" },
  { query: "露营帐篷", layer: "品牌词" },
];

export const DEMO_PRODUCTS: DemoProduct[] = [
  {
    id: "demo-p-001",
    title: "星云降噪蓝牙耳机 Pro",
    category: "耳机",
    image_url: null,
    price: "399.00",
  },
  {
    id: "demo-p-002",
    title: "星云 Air 真无线蓝牙耳机",
    category: "耳机",
    image_url: null,
    price: "199.00",
  },
  {
    id: "demo-p-003",
    title: "云雀运动蓝牙耳机 防水版",
    category: "耳机",
    image_url: null,
    price: "259.00",
  },
  {
    id: "demo-p-004",
    title: "北岸羊毛双面呢大衣 女款",
    category: "女装",
    image_url: null,
    price: "899.00",
  },
  {
    id: "demo-p-005",
    title: "北岸羊绒混纺长款大衣",
    category: "女装",
    image_url: null,
    price: "1299.00",
  },
  {
    id: "demo-p-006",
    title: "小鹿儿童保温杯 316 不锈钢",
    category: "母婴",
    image_url: null,
    price: "129.00",
  },
  {
    id: "demo-p-007",
    title: "小鹿儿童吸管保温杯 500ml",
    category: "母婴",
    image_url: null,
    price: "99.00",
  },
  {
    id: "demo-p-008",
    title: "晶盾 iPhone 15 磁吸手机壳",
    category: "数码配件",
    image_url: null,
    price: "79.00",
  },
  {
    id: "demo-p-009",
    title: "晶盾 iPhone 15 透明防摔壳",
    category: "数码配件",
    image_url: null,
    price: "59.00",
  },
  {
    id: "demo-p-010",
    title: "毛球成猫粮 10kg 鸡肉味",
    category: "宠物",
    image_url: null,
    price: "329.00",
  },
  {
    id: "demo-p-011",
    title: "风屿 1.5 匹变频空调 一级能效",
    category: "家电",
    image_url: null,
    price: "2399.00",
  },
  {
    id: "demo-p-012",
    title: "野径双人露营帐篷 防雨",
    category: "户外",
    image_url: null,
    price: "499.00",
  },
];

const GENERIC_RESULTS = DEMO_PRODUCTS.slice(0, 6);

export const DEMO_SEARCH_RESULTS: Record<string, DemoProduct[]> = {
  无线蓝牙耳机: DEMO_PRODUCTS.slice(0, 6),
  女士羊毛大衣: [DEMO_PRODUCTS[3], DEMO_PRODUCTS[4], ...DEMO_PRODUCTS.slice(0, 4)],
  儿童保温杯: DEMO_PRODUCTS.slice(5, 9),
  零结果测试词: [],
};

export function demoResultsFor(query: string): DemoProduct[] {
  return DEMO_SEARCH_RESULTS[query] ?? GENERIC_RESULTS;
}

/** Deterministic search response for the demo connector. */
export function demoSearch(
  query: string,
  size: number,
): { data: DemoProduct[] } {
  const limit = Math.max(1, Math.min(Number.isFinite(size) ? size : 10, 20));
  return { data: demoResultsFor(query).slice(0, limit) };
}

export interface DemoCaseSpec {
  id: string;
  query: string;
  title: string;
  description: string;
  source: CaseSource;
  status: CaseStatus;
  severity: CaseSeverity;
  ageDays: number;
  recurrenceCount?: number;
  variantId?: string;
  variantKey?: string;
}

/** The 12-case demo narrative from the design spec §6.4. */
export const DEMO_CASES: DemoCaseSpec[] = [
  {
    id: "demo-case-01",
    query: "无线蓝牙耳机",
    title: "无线蓝牙耳机搜索出现零结果",
    description: "大促期间核心词搜索无结果，疑似索引切换异常。",
    source: "patrol",
    status: "reopened",
    severity: "critical",
    ageDays: 12,
    recurrenceCount: 1,
  },
  {
    id: "demo-case-02",
    query: "女士羊毛大衣",
    title: "羊毛大衣搜索混入针织衫",
    description: "搜索女士羊毛大衣，结果前两位均为针织衫。",
    source: "manual",
    status: "attributed",
    severity: "high",
    ageDays: 9,
  },
  {
    id: "demo-case-03",
    query: "儿童保温杯",
    title: "儿童保温杯结果与查询不相关",
    description: "搜索结果混入成人保温杯和杯套。",
    source: "webhook",
    status: "triaged",
    severity: "medium",
    ageDays: 2,
  },
  {
    id: "demo-case-04",
    query: "iPhone 15 手机壳",
    title: "手机壳搜索结果缺货",
    description: "多个颜色缺货，用户反馈找不到可购买商品。",
    source: "manual",
    status: "new",
    severity: "low",
    ageDays: 0,
  },
  {
    id: "demo-case-05",
    query: "猫粮 10kg",
    title: "猫粮大包装排序靠后",
    description: "10kg 猫粮排在 2kg 小包装之后。",
    source: "patrol",
    status: "pending_regression",
    severity: "high",
    ageDays: 6,
  },
  {
    id: "demo-case-06",
    query: "空调 1.5匹",
    title: "空调匹数属性缺失",
    description: "部分商品标题未写匹数，搜索 1.5 匹时召回不到。",
    source: "manual",
    status: "closed",
    severity: "medium",
    ageDays: 14,
  },
  {
    id: "demo-case-07",
    query: "露营帐篷",
    title: "帐篷搜索结果类目错误",
    description: "搜索结果出现天幕和折叠椅，帐篷排在后页。",
    source: "patrol",
    status: "fixing",
    severity: "medium",
    ageDays: 7,
  },
  {
    id: "demo-case-08",
    query: "防晒霜 50ml",
    title: "防晒霜容量排序异常",
    description: "50ml 规格排在 100ml 之后。",
    source: "manual",
    status: "attributed",
    severity: "low",
    ageDays: 4,
  },
  {
    id: "demo-case-09",
    query: "机械键盘 87键",
    title: "机械键盘配列识别错误",
    description: "87 键搜索出现 104 键和鼠标。",
    source: "webhook",
    status: "triaged",
    severity: "high",
    ageDays: 1,
  },
  {
    id: "demo-case-10",
    query: "婴儿纸尿裤",
    title: "纸尿裤尺码召回缺失",
    description: "L 码纸尿裤未召回。",
    source: "patrol",
    status: "new",
    severity: "low",
    ageDays: 0,
  },
  {
    id: "demo-case-11",
    query: "运动鞋 42码",
    title: "运动鞋尺码过滤失效",
    description: "筛选 42 码后仍出现 38 码。",
    source: "manual",
    status: "fixing",
    severity: "critical",
    ageDays: 8,
    variantId: "exp-0912:B",
    variantKey: "B",
  },
  {
    id: "demo-case-12",
    query: "咖啡豆 1kg",
    title: "咖啡豆产地同义词缺失",
    description: "搜索耶加雪菲没有召回对应咖啡豆。",
    source: "manual",
    status: "closed",
    severity: "medium",
    ageDays: 11,
    variantId: "exp-0912:control",
    variantKey: "control",
  },
];
