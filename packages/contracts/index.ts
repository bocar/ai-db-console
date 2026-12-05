import { z } from 'zod';

export const engines = ['mysql', 'tidb', 'postgresql', 'dm8'] as const;
export type Engine = typeof engines[number];

export const connectionInput = z.object({
  name: z.string().trim().min(1).max(100),
  engine: z.enum(engines),
  host: z.string().trim().min(1).max(255),
  port: z.number().int().min(1).max(65535),
  database: z.string().trim().max(128),
  user: z.string().trim().min(1).max(128),
  password: z.string().max(4096).optional(),
  tls: z.boolean(),
  aiEnabled: z.boolean(),
}).refine((value) => value.engine === 'dm8' || value.database.length > 0, {
  message: '请输入数据库名称', path: ['database'],
});
export type ConnectionInput = z.infer<typeof connectionInput>;
export type ConnectionSummary = Omit<ConnectionInput, 'password'> & { id: string; targetId: string; revision: string; hasPassword: boolean };

export const objectRef = z.object({ schema: z.string().min(1).max(256), name: z.string().min(1).max(256) });
export type ObjectRef = z.infer<typeof objectRef>;
export type DbObject = ObjectRef & { kind: 'table' | 'view' };
export type DbColumn = { name: string; type: string; nullable: boolean; comment?: string; defaultValue?: string };
export type DbConstraint = { name: string; kind: string; definition: string };
export type DbStructure = DbObject & {
  columns: DbColumn[];
  constraints: DbConstraint[];
  indexes: { name: string; definition: string }[];
  ddl: string;
  reconstructed: boolean;
};

export const queryTask = z.string().regex(/^[a-f0-9]{32}$/);
export const sqlInput = z.object({ task: queryTask.optional(), revision: z.string().regex(/^[a-f0-9]{64}$/), schema: objectRef.shape.schema, sql: z.string().trim().min(1).max(64_000), confirmation: z.string().uuid().optional() });
export type SqlOperation = 'SELECT' | 'INSERT' | 'UPDATE' | 'DELETE' | 'CREATE TABLE';
export type SqlResult = { columns: string[]; rows: unknown[][]; affected: number | null; truncated: boolean };
export type SqlOutcome =
  | { status: 'confirm'; operation: SqlOperation; confirmation: string }
  | ({ status: 'ok'; operation: SqlOperation } & SqlResult);

export const chatInput = z.object({
  conversationId: z.string().uuid().optional(),
  schema: z.string().min(1).max(256),
  prompt: z.string().trim().min(1).max(8000),
  draft: z.string().max(32_000).default(''),
});
export type ChatInput = z.infer<typeof chatInput>;
export type ChatReply = { conversationId: string; message: string; sql: string | null };
