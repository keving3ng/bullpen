export interface Bounded<T> {
  items: T[];
  cutAt?: number;
}

export function servedUpTo<T>(items: T[], serverLimit: number): Bounded<T> {
  return items.length < serverLimit ? { items } : { items, cutAt: serverLimit };
}

export function firstOfMore<T>(items: readonly T[], limit: number): Bounded<T> {
  return items.length <= limit ? { items: [...items] } : { items: items.slice(0, limit), cutAt: limit };
}
