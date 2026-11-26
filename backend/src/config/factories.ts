// 厂别（工厂）列表：目前共 5 个厂
export const FACTORIES = ['S1', 'S2', 'W2', 'W8', 'W15'] as const;

export function isValidFactory(v: any): boolean {
  return FACTORIES.includes(String(v ?? '').trim() as any);
}
