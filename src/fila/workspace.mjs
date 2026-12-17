import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';

function gitWithEnv(cwd, extra, ...args) {
  // No external hooks, credential helpers, URL rewrites or global smudge filters.
  return execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args], {
    cwd, timeout: 90_000, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: '/usr/bin:/bin', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
      GIT_ALLOW_PROTOCOL: 'file', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C', ...extra },
  });
}

export const git = (cwd, ...args) => gitWithEnv(cwd, {}, ...args);

// Local coordinator only. Never use either checkout's index, hooks, branch or remote.
export function candidate(batch, folder) {
  if (projectBase(batch.project) !== batch.base || inspect(batch.dir).hash !== batch.snapshot)
    throw new Error('A base ou a entrega mudou antes de preservar a cópia.');
  const isolated = { GIT_INDEX_FILE:path.join(folder,'index'), GIT_WORK_TREE:batch.dir };
  const command = (...args) => gitWithEnv(batch.project, isolated, ...args).toString().trim();
  command('read-tree',batch.base);
  command('add','-A','--',':/');
  const tree = command('write-tree');
  const commit = tree === command('rev-parse',batch.base+'^{tree}') ? batch.base :
    command('-c','user.name=Rodizio','-c','user.email=rodizio@localhost',
      'commit-tree',tree,'-p',batch.base,'-m','Preserva a entrega local do lote '+batch.id+' para testes');
  const checked = verifyTree(batch,commit);
  if (inspect(batch.dir).hash !== batch.snapshot || checked.tree !== tree)
    throw new Error('A entrega mudou durante a preparação dos testes.');
  // A private ref pins the candidate for the review, without checking it out in the project.
  const ref = 'refs/rodizio/validacoes/'+batch.id+'/'+batch.snapshot;
  try { git(batch.project,'update-ref',ref,commit,''); }
  catch {
    const existing = command('rev-parse','--verify',ref+'^{commit}');
    if (command('rev-parse',existing+'^{tree}') !== tree ||
        (existing !== batch.base && command('rev-parse',existing+'^') !== batch.base))
      throw new Error('Referência de validação anterior incompatível.');
    checked.commit = existing;
  }
  const copy = path.join(folder,'codigo');
  fs.mkdirSync(copy,{mode:0o700});
  command('checkout-index','--all','--prefix='+copy+'/');
  verifyTree(batch,checked.commit,copy);
  fs.unlinkSync(isolated.GIT_INDEX_FILE);
  return { ...checked, ref };
}

// Lands the accepted copy as a local branch of the project, rooted at the lot's base.
// It never checks out, merges or pushes: what happens to the branch is the owner's call.
export function deliver(batch, message) {
  const branch = 'rodizio/' + batch.id;
  if (!batch.dir || !fs.existsSync(batch.dir)) throw new Error('A cópia do lote não existe mais.');
  if (!fs.existsSync(batch.project)) throw new Error('A pasta do projeto não existe mais: ' + batch.project + '.');
  if (inspect(batch.dir).hash !== batch.snapshot)
    throw new Error('A cópia mudou depois do aceite. Confira os arquivos antes de entregar.');
  const folder = fs.mkdtempSync(path.join(path.dirname(batch.dir), 'entrega-'));
  try {
    const isolated = { GIT_INDEX_FILE:path.join(folder,'index'), GIT_WORK_TREE:batch.dir };
    const command = (...args) => gitWithEnv(batch.project, isolated, ...args).toString().trim();
    command('read-tree', batch.base);
    command('add', '-A', '--', ':/');
    const tree = command('write-tree');
    // What the owner reviews: the paths that differ from the lot's base, not every file in the tree.
    const changed = command('diff-tree', '-r', '--name-only', batch.base, tree).split('\n').filter(Boolean).length;
    if (batch.delivery?.commit && batch.delivery.tree === tree) {
      const { error, ...same } = batch.delivery;
      return { ...same, changed };
    }
    const moved = () => new Error('O branch ' + branch + ' mudou fora do Rodízio. Nada foi sobrescrito.');
    let current = '';
    try { current = command('rev-parse', '--verify', '-q', 'refs/heads/' + branch); } catch { /* no branch yet */ }
    if (current && current !== batch.delivery?.commit) throw moved();
    const parent = current || batch.base;
    if (command('rev-parse', parent + '^{tree}') === tree) throw new Error('A cópia não tem alterações sobre a base.');
    const commit = command('-c','user.name=Rodizio','-c','user.email=rodizio@localhost',
      'commit-tree', tree, '-p', parent, '-m', message);
    const { files } = verifyTree(batch, commit);
    // Compare and swap: a branch created or moved in the meantime is never overwritten.
    try { command('update-ref', 'refs/heads/' + branch, commit, current); }
    catch { throw moved(); }
    return { branch, commit, tree, files, changed, at:Date.now() };
  } finally {
    fs.rmSync(folder, { recursive:true, force:true });
  }
}

export function projectBase(project) {
  if (!path.isAbsolute(project) || project.includes('\n') || fs.realpathSync(project) !== project)
    throw new Error('Use o caminho absoluto da raiz Git.');
  try {
    if (git(project, 'rev-parse', '--show-toplevel').toString().trimEnd() === project)
      return git(project, 'rev-parse', '--verify', 'HEAD^{commit}').toString().trim();
  } catch { /* invalid or empty repository */ }
  throw new Error('Escolha a raiz de um repositório Git local com pelo menos um commit.');
}

// Linked worktrees have different roots and indexes but share this Git directory.
export function repositoryKey(project) {
  const common = git(project, 'rev-parse', '--path-format=absolute', '--git-common-dir').toString().trimEnd();
  const { dev, ino } = fs.statSync(common, { bigint:true });
  return dev + ':' + ino;
}

// Anchor the policy in the trusted repository, not in a path prefix supplied by a job.
export function registeredCheckout(root, project) {
  return git(root, 'worktree', 'list', '--porcelain', '-z').toString().split('\0').includes('worktree ' + project);
}

export function checkout(home, batch) {
  const parent = path.join(home, 'lotes', batch.id);
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  if (projectBase(batch.project) !== batch.base) throw new Error('O commit mudou antes da cópia. Crie outro lote.');
  const dir = fs.mkdtempSync(path.join(parent, 'codigo-'));
  git(parent, 'clone', '--no-local', '--no-tags', '--single-branch', '--no-checkout', '--', batch.project, dir);
  git(dir, 'remote', 'remove', 'origin');
  git(dir, 'checkout', '-b', 'rodizio-' + batch.id, batch.base);
  git(dir, 'config', 'user.name', 'Rodizio');
  git(dir, 'config', 'user.email', 'rodizio@localhost');
  return dir;
}

export function inspect(dir) {
  const commit = projectBase(dir);
  const changes = git(dir, 'status', '--porcelain=v1', '-uall').toString();
  const hash = createHash('sha256').update(commit).update(changes)
    .update(git(dir, 'diff', '--binary', '--no-ext-diff', '--no-textconv', 'HEAD'))
    .update(git(dir, 'diff', '--cached', '--binary', '--no-ext-diff', '--no-textconv'));
  for (const name of git(dir, 'ls-files', '-z', '--others', '--exclude-standard').toString().split('\0').filter(Boolean)) {
    const file = path.join(dir, name);
    const info = fs.lstatSync(file);
    hash.update(name);
    if (info.isSymbolicLink()) hash.update(fs.readlinkSync(file));
    else if (info.isFile() && info.size <= 64 * 1024 * 1024) hash.update(fs.readFileSync(file));
    else throw new Error('Arquivo novo exige revisão manual.');
  }
  return { commit, changes: changes.slice(0, 3000), hash: hash.digest('hex'),
    conflict: git(dir, 'ls-files', '-u').length > 0 };
}

// Compare the checkout itself. Never stage files or run filters in the worker's copy.
export function verifyTree(batch, commit, copy = batch.dir) {
  if (typeof commit !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit))
    throw new Error('Informe o hash completo do commit testado.');
  const source = (...args) => git(batch.project, '--no-replace-objects', ...args).toString();
  let tree, entries;
  try {
    if (source('cat-file', '-t', commit).trim() !== 'commit') throw new Error();
    tree = source('rev-parse', '--verify', commit + '^{tree}').trim();
    entries = source('ls-tree', '-rz', '--full-tree', commit);
  } catch {
    throw new Error('O commit testado precisa existir no repositório de origem.');
  }
  const mismatch = () => { throw new Error('A cópia difere do commit testado. Confira os arquivos e repita os testes afetados.'); };
  const expected = new Map();
  for (const entry of entries.split('\0').filter(Boolean)) {
    const match = /^(100644|100755|120000) blob ([0-9a-f]+)\t(.+)$/s.exec(entry);
    if (!match || entry.includes('\uFFFD')) throw new Error('Árvore com submódulo ou nome incompatível.');
    expected.set(match[3], { mode: match[1], oid: match[2] });
  }
  const names = git(batch.dir, 'ls-files', '-z', '--cached', '--others', '--exclude-standard').toString();
  const files = expected.size;
  for (const name of new Set(names.split('\0').filter(Boolean))) {
    if (name.includes('\uFFFD')) mismatch();
    const file = path.join(copy, name);
    const parent = path.dirname(file);
    let info;
    try {
      if (fs.realpathSync(parent) !== parent) mismatch();
      info = fs.lstatSync(file);
    } catch (err) {
      if (err.code === 'ENOENT') continue; // Deleted tracked file.
      throw err;
    }
    const target = expected.get(name);
    const mode = info.isSymbolicLink() ? '120000' : info.mode & 0o100 ? '100755' : '100644';
    if (!target || target.mode !== mode || (!info.isFile() && !info.isSymbolicLink())) mismatch();
    if (info.size > 64 * 1024 * 1024) throw new Error('Arquivo grande exige conferência manual.');
    const bytes = info.isSymbolicLink() ? fs.readlinkSync(file, { encoding:'buffer' }) : fs.readFileSync(file);
    const oid = createHash(commit.length === 40 ? 'sha1' : 'sha256')
      .update('blob ' + bytes.length + '\0').update(bytes).digest('hex');
    if (oid !== target.oid) mismatch();
    expected.delete(name);
  }
  if (expected.size) mismatch();
  return { commit, tree, files };
}
