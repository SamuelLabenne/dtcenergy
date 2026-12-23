import type { ComponentChildren } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { accept, downloadFile, fileProblem, uploadFile, type Kind } from './files';
import { currentRole, logout, path, type Role } from './supabase';

/** Loads data and offers a reload. */
export function useData<T>(load: () => Promise<T>, deps: unknown[] = []) {
  const [state, set] = useState<{ data?: T; error?: boolean }>({});
  const run = useRef(0);
  const reload = async () => {
    const mine = ++run.current;
    try {
      const data = await load();
      if (mine === run.current) set({ data });
    } catch (e) {
      console.error(e);
      if (mine === run.current) set((old) => ({ ...old, error: true }));
    }
  };
  useEffect(() => {
    set({});
    reload();
    return () => { run.current++; };
  }, deps);
  return { ...state, reload };
}

export function Loading({ error, retry }: { error?: boolean; retry: () => void }) {
  return error
    ? <p class="notice bad" role="alert">Laden is niet gelukt. <button class="link" onClick={retry}>Opnieuw proberen</button></p>
    : <p class="muted" role="status">Laden</p>;
}

/** Header plus access check: sends people to the page that fits their login. */
export function Shell({ role, nav, children }: { role: Role; nav?: ComponentChildren; children: ComponentChildren }) {
  const [state, setState] = useState<'checking' | 'ok' | 'error'>('checking');
  const check = async () => {
    setState('checking');
    try {
      const actual = await currentRole();
      if (actual === role) setState('ok');
      else if (!actual) location.replace(path('/login/'));
      else location.replace(path(actual === 'admin' ? '/admin/' : '/portaal/'));
    } catch (e) {
      console.error(e);
      setState('error');
    }
  };
  useEffect(() => { check(); }, []);
  return (
    <>
      <header>
        <div class="wrap bar">
          <a class="brand" href={path('/')}>DTC <span>Energy</span></a>
          {state === 'ok' && nav}
          {state !== 'checking' && <button class="plain" onClick={logout}>Uitloggen</button>}
        </div>
      </header>
      <main class="wrap app">
        {state === 'ok' ? children : <Loading error={state === 'error'} retry={check} />}
      </main>
    </>
  );
}

export type Doc = { id: string; file_name: string; storage_path: string; kind: Kind; uploaded_at: string };

export function DownloadButton({ doc }: { doc: Doc }) {
  const [state, setState] = useState<'idle' | 'busy' | 'error'>('idle');
  return (
    <>
      <button class="secondary" disabled={state === 'busy'} aria-label={`Download ${doc.file_name}`}
        onClick={async () => {
          setState('busy');
          try { await downloadFile(doc); setState('idle'); } catch (e) { console.error(e); setState('error'); }
        }}>Download</button>
      {state === 'error' && <span class="bad" role="alert">Downloaden is niet gelukt.</span>}
    </>
  );
}

/** File picker that uploads straight away, one file after another. */
export function Upload({ orderId, kind, label, onUploaded }: {
  orderId: string; kind: Kind; label: string;
  onUploaded: (documentId: string | null) => void | Promise<void>;
}) {
  const [busy, setBusy] = useState('');
  const [errors, setErrors] = useState<string[]>([]);
  async function pick(input: HTMLInputElement) {
    const files = [...(input.files ?? [])];
    input.value = '';
    const problems: string[] = [];
    setErrors([]);
    for (const [i, file] of files.entries()) {
      setBusy(files.length > 1 ? `Bestand ${i + 1} van ${files.length} uploaden` : 'Bezig met uploaden');
      const problem = fileProblem(file, kind);
      if (problem) { problems.push(`${file.name}: ${problem}`); continue; }
      try {
        await onUploaded(await uploadFile(orderId, file, kind));
      } catch (e) {
        console.error(e);
        problems.push(`${file.name}: uploaden is niet gelukt. Probeer het opnieuw.`);
      }
    }
    setErrors(problems);
    setBusy('');
  }
  return (
    <div class="upload">
      <label class={`button ${busy ? 'busy' : ''}`}>
        {busy || label}
        <input type="file" multiple accept={accept[kind]} disabled={!!busy} onChange={(e) => pick(e.currentTarget)} />
      </label>
      <div role="status">{errors.map((e) => <p class="bad">{e}</p>)}</div>
    </div>
  );
}
