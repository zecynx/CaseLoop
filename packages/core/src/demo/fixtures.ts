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
