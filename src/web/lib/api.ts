import type {
  ActivityResponse,
  AddMessageRequest,
  ApiError,
  CreateDirRequest,
  CreateDocRequest,
  DeleteDirRequest,
  DirResponse,
  DocInfo,
  CreateThreadRequest,
  MarkdownResponse,
  ProjectInfo,
  RenameDirRequest,
  RenameDirResponse,
  RenameDocRequest,
  RenameDocResponse,
  RevisionDetail,
  RevisionInfo,
  RevisionListResponse,
  SearchResponse,
  Thread,
  ThreadListResponse,
  ThreadStatus,
  TreeResponse,
  TriggerResponse,
  UpdateThreadRequest,
  UploadDocResponse,
  UploadMessageResponse,
} from '../../shared/api.ts';

/** Error for a non-2xx response; `code` comes from the server's {@link ApiError} body. */
export class ApiRequestError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(path, {
    method,
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let data: unknown = undefined;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = undefined;
    }
  }
  if (!response.ok) {
    const error = data as Partial<ApiError> | undefined;
    throw new ApiRequestError(response.status, error?.code ?? 'http-' + response.status, error?.error ?? response.statusText);
  }
  return data as T;
}

function query(params: Record<string, string | number | null | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) if (value !== null && value !== undefined) search.set(key, String(value));
  const text = search.toString();
  return text ? '?' + text : '';
}

/** Typed wrapper around the browser part of the HTTP API (SPEC §4.6). */
export const api = {
  project: () => request<ProjectInfo>('GET', '/api/project'),
  tree: () => request<TreeResponse>('GET', '/api/tree'),

  createDoc: (body: CreateDocRequest) => request<DocInfo>('POST', '/api/docs', body),
  renameDoc: (id: number, body: RenameDocRequest) => request<RenameDocResponse>('PATCH', `/api/docs/${id}`, body),
  deleteDoc: (id: number) => request<unknown>('DELETE', `/api/docs/${id}`),
  restoreDoc: (id: number) => request<DocInfo>('POST', `/api/docs/${id}/restore`),
  createDir: (body: CreateDirRequest) => request<DirResponse>('POST', '/api/dirs', body),
  renameDir: (body: RenameDirRequest) => request<RenameDirResponse>('PATCH', '/api/dirs', body),
  deleteDir: (body: DeleteDirRequest) => request<DirResponse>('DELETE', '/api/dirs', body),
  markdown: (id: number, rev?: number) => request<MarkdownResponse>('GET', `/api/docs/${id}/markdown${query({ rev })}`),
  markSeen: (id: number, revId: number) => request<unknown>('POST', `/api/docs/${id}/seen`, { revId }),

  docRevisions: (id: number, before?: number | null, limit?: number) =>
    request<RevisionListResponse>('GET', `/api/docs/${id}/revisions${query({ before, limit })}`),
  revert: (id: number, revId: number) => request<RevisionInfo>('POST', `/api/docs/${id}/revert`, { revId }),
  revisions: (before?: number | null, limit?: number) => request<RevisionListResponse>('GET', `/api/revisions${query({ before, limit })}`),
  revision: (id: number) => request<RevisionDetail>('GET', `/api/revisions/${id}`),

  threads: (params: { docId?: number | null; status?: ThreadStatus } = {}) =>
    request<ThreadListResponse>('GET', `/api/threads${query({ docId: params.docId, status: params.status })}`),
  thread: (id: number) => request<Thread>('GET', `/api/threads/${id}`),
  createThread: (body: CreateThreadRequest) => request<Thread>('POST', '/api/threads', body),
  addMessage: (threadId: number, body: AddMessageRequest) => request<Thread>('POST', `/api/threads/${threadId}/messages`, body),
  resolveThread: (id: number) => request<Thread>('POST', `/api/threads/${id}/resolve`),
  reopenThread: (id: number) => request<Thread>('POST', `/api/threads/${id}/reopen`),
  readThread: (id: number) => request<Thread>('POST', `/api/threads/${id}/read`),
  updateThread: (id: number, body: UpdateThreadRequest) => request<Thread>('PATCH', `/api/threads/${id}`, body),

  trigger: () => request<TriggerResponse>('POST', '/api/trigger'),
  search: (q: string) => request<SearchResponse>('GET', `/api/search${query({ q })}`),
  activity: (before?: string | null, limit?: number) => request<ActivityResponse>('GET', `/api/activity${query({ before, limit })}`),

  /** Raw-body upload: an image for a document (`assets/` next to it) or a thread attachment. */
  uploadDocImage: (docId: number, file: Blob, name: string) => upload<UploadDocResponse>({ kind: 'doc', docId, name }, file),
  uploadAttachment: (file: Blob, name: string) => upload<UploadMessageResponse>({ kind: 'message', name }, file),
};

async function upload<T>(params: Record<string, string | number>, file: Blob): Promise<T> {
  const response = await fetch(`/api/uploads${query(params)}`, {
    method: 'POST',
    headers: { 'Content-Type': file.type || 'application/octet-stream' },
    body: file,
  });
  const data = (await response.json().catch(() => undefined)) as Partial<ApiError> | undefined;
  if (!response.ok) throw new ApiRequestError(response.status, data?.code ?? 'http-' + response.status, data?.error ?? response.statusText);
  return data as T;
}

/** German text for an API error, for inline display. */
export function errorText(error: unknown): string {
  if (error instanceof ApiRequestError) {
    if (error.code === 'conflict') return 'Dieser Pfad existiert bereits.';
    if (error.code === 'invalid-path') return 'Ungültiger Pfad.';
    if (error.code === 'not-found') return 'Nicht gefunden.';
    return `Fehler ${error.status}: ${error.message}`;
  }
  return 'Server nicht erreichbar.';
}
