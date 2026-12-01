// The only thing the engine needs from a database: run SQL with $1,$2... parameters, and run several statements in one transaction.
export interface Db {
  q<T = any>(text: string, params?: any[]): Promise<T[]>;
  tx<T>(fn: (t: Db) => Promise<T>): Promise<T>;
}
export interface Cfg {
  privacySalt: string;                 // secret used to hash the phone numbers of people who verify reports
  maxReportsPerPhoneDay: number;
  maxVerifsPerPhoneDay: number;
  escalationHours: { HIGH: number; MEDIUM: number; LOW: number };
}
export interface Ctx { db: Db; cfg: Cfg }
export const DEFAULT_CFG = (salt: string): Cfg => ({ privacySalt: salt, maxReportsPerPhoneDay: 5, maxVerifsPerPhoneDay: 10, escalationHours: { HIGH: 2, MEDIUM: 24, LOW: 72 } });
export class Invalid extends Error { }
