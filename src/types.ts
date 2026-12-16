export type Page =
  | "docs-customers"
  | "cabinet"
  | "overview"
  | "contracts"
  | "leads"
  | "statistics"
  | "photo-bank"
  | "technical"
  | "technical-visits"
  | "wordstat"
  | "dzen"
  | "history"
  | "settings"
  | "accounts";
export interface AccountIdentity {
  id: string | null;
  login: string | null;
  name: string;
  role: "admin" | "sales" | "shared";
}
export interface Session {
  authenticated: boolean;
  configured: boolean;
  account?: AccountIdentity;
}
export interface Job {
  createdBy?: {
    id: string | null;
    name: string;
    kind: "account" | "shared";
  } | null;
  id: string;
  kind?: string;
  service?: string;
  title: string;
  status: string;
  createdAt: string;
  error?: string | null;
  downloadUrl?: string | null;
  result?: {
    company?: string[];
    missing?: string[];
    number?: string;
    draft?: boolean;
    templateVersion?: number;
    templateId?: string;
    templateSha256?: string;
  };
}
export interface Dashboard {
  events: Job[];
  documentsAvailable: boolean;
  stats: {
    documents: number;
    batches: number;
    active: number;
    newLeads?: number;
  };
}
export interface System {
  documents: {
    available: boolean;
    aiConfigured: boolean;
    templates?: number;
    usage?: { all_total: number; all_count: number; month_total: number };
  };
  wordstat: { configured: boolean };
  sessionHours: number;
}
export interface Batch {
  id: string;
  createdAt: string;
  queries: string[];
  regionName: string;
  regionId: string;
  status: string;
  processed: number;
  total: number;
  semanticCount: number;
  uniqueCount: number;
  currentQuery: string;
  retryAt?: string;
  downloadUrl?: string;
  error?: string;
  items: {
    phrase: string;
    totalCount: number | string;
    status: string;
    semanticCount: number;
    error?: string;
  }[];
}
