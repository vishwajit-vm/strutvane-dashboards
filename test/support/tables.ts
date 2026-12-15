// The generated `.strutvane/types/models.d.ts` of the test app: it tells the framework's typed
// `Model('invoices')` which columns exist (declaration merging into TableRegistry).

/** A row of `invoices`. */
export interface InvoiceRow {
  id: number
  tenant_id: string
  customer_id: number | null
  owner_id: number
  status: 'draft' | 'sent' | 'paid' | 'void'
  paid: boolean
  total: string | null
  discount: number | null
  quantity: number
  country: string | null
  issued_on: string | null
  sent_at: Date | null
  api_token: string | null
  internal_note: string | null
  notes: string | null
  created_at: Date | null
  updated_at: Date | null
  deleted_at: Date | null
}

/** What creating an invoice takes. */
export interface NewInvoice {
  customer_id?: number | null
  owner_id?: number
  status?: 'draft' | 'sent' | 'paid' | 'void'
  paid?: boolean
  total?: string | null
  discount?: number | null
  quantity?: number
  country?: string | null
  issued_on?: string | null
  sent_at?: Date | null
  api_token?: string | null
  internal_note?: string | null
  notes?: string | null
}

/** A row of `posts` (the lead's table). */
export interface PostRow {
  id: number
  tenant_id: string
  name: string | null
  content: string | null
  email: string
  created_at: Date | null
  updated_at: Date | null
}

/** What creating a post takes. */
export interface NewPost {
  name?: string | null
  content?: string | null
  email: string
  created_at?: Date | null
  updated_at?: Date | null
}

declare module '@strutvane/framework/database' {
  interface TableRegistry {
    invoices: { row: InvoiceRow; insert: NewInvoice; update: Partial<NewInvoice>; json: object }
    posts: { row: PostRow; insert: NewPost; update: Partial<NewPost>; json: object }
  }
}
