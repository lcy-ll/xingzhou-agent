/** SSH 服务器、凭据（本机凭据文件托管）与审计日志设置面板。 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { engineCall } from '../../bridge';

interface SshCheckResult {
  ok: boolean;
  message: string;
  fingerprint?: string;
  checkedAt: string;
}

interface SshServer {
  id: string;
  name: string;
  host: string;
  port: number;
  user: string;
  production: boolean;
  credentialId: string;
  notes: string;
  lastCheck?: SshCheckResult;
  createdAt: string;
  updatedAt: string;
}

interface SshCredential {
  id: string;
  label: string;
  kind: 'key_file' | 'managed_key' | 'agent' | 'password' | string;
  fingerprint: string;
  storageRef: string;
  mask?: string;
  createdAt: string;
}

interface SshAuditEntry {
  id: string;
  serverId: string;
  botId: string;
  sessionId: string;
  command: string;
  exitCode?: number | null;
  createdAt: string;
}

interface SshLease {
  id: string;
  sessionId: string;
  botId: string;
  serverId: string;
  level: string;
  grantedAt: string;
  expiresAt: string;
  revokedAt?: string | null;
}

type SshSubTab = 'servers' | 'credentials' | 'audit';

interface SshSettingsPanelProps {
  onServersChanged?: () => void;
}

function formatTime(iso?: string): string {
  if (!iso) return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('zh-CN', { hour12: false });
}

export function SshSettingsPanel({ onServersChanged }: SshSettingsPanelProps) {
  const [subTab, setSubTab] = useState<SshSubTab>('servers');
  const [servers, setServers] = useState<SshServer[]>([]);
  const [credentials, setCredentials] = useState<SshCredential[]>([]);
  const [auditEntries, setAuditEntries] = useState<SshAuditEntry[]>([]);
  const [leases, setLeases] = useState<SshLease[]>([]);
  const [auditServerFilter, setAuditServerFilter] = useState('');
  const [busy, setBusy] = useState(false);
  const [testingId, setTestingId] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  // 服务器表单状态
  const [editId, setEditId] = useState('');
  const [svName, setSvName] = useState('');
  const [svHost, setSvHost] = useState('');
  const [svPort, setSvPort] = useState('22');
  const [svUser, setSvUser] = useState('');
  const [svCredId, setSvCredId] = useState('');
  const [svProd, setSvProd] = useState(false);
  const [svNotes, setSvNotes] = useState('');

  // 凭据表单状态
  const [credLabel, setCredLabel] = useState('');
  const [credKind, setCredKind] = useState<'key_file' | 'managed_key' | 'agent'>('key_file');
  const [credKeyPath, setCredKeyPath] = useState('~/.ssh/id_ed25519');
  const [credPrivateKey, setCredPrivateKey] = useState('');

  const credMap = useMemo(() => new Map(credentials.map((c) => [c.id, c])), [credentials]);
  const serverMap = useMemo(() => new Map(servers.map((s) => [s.id, s])), [servers]);

  const loadAll = useCallback(async (serverFilter = auditServerFilter) => {
    setBusy(true);
    setError('');
    try {
      const [svList, credList, audRes, leaseRes] = await Promise.all([
        engineCall<SshServer[]>('ssh.servers.list'),
        engineCall<SshCredential[]>('ssh.credentials.list'),
        engineCall<SshAuditEntry[]>('ssh.audit.list', { serverId: serverFilter, limit: 200 }),
        engineCall<SshLease[]>('ssh.leases.list', { activeOnly: true }),
      ]);
      setServers(Array.isArray(svList) ? svList : []);
      setCredentials(Array.isArray(credList) ? credList : []);
      setAuditEntries(Array.isArray(audRes) ? audRes : []);
      setLeases(Array.isArray(leaseRes) ? leaseRes : []);
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载 SSH 配置失败');
    } finally {
      setBusy(false);
    }
  }, [auditServerFilter]);

  useEffect(() => {
    // 审计筛选变化时重新拉取；统一由该副作用触发，避免 onChange 与副作用互相覆盖结果。
    void loadAll(auditServerFilter);
  }, [auditServerFilter]);

  const resetServerForm = () => {
    setEditId('');
    setSvName('');
    setSvHost('');
    setSvPort('22');
    setSvUser('');
    setSvCredId('');
    setSvProd(false);
    setSvNotes('');
  };

  const startEditServer = (sv: SshServer) => {
    setEditId(sv.id);
    setSvName(sv.name);
    setSvHost(sv.host);
    setSvPort(String(sv.port || 22));
    setSvUser(sv.user || '');
    setSvCredId(sv.credentialId || '');
    setSvProd(Boolean(sv.production));
    setSvNotes(sv.notes || '');
    setNotice('');
    setError('');
  };

  const saveServer = async () => {
    if (!svHost.trim()) {
      setError('请填写主机地址（Host）');
      return;
    }
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const portNum = Number.parseInt(svPort, 10);
      await engineCall<SshServer>('ssh.servers.upsert', {
        id: editId || undefined,
        name: svName.trim() || svHost.trim(),
        host: svHost.trim(),
        port: Number.isFinite(portNum) && portNum > 0 && portNum <= 65535 ? portNum : 22,
        user: svUser.trim(),
        production: svProd,
        credentialId: svCredId,
        notes: svNotes.trim(),
      });
      resetServerForm();
      await loadAll();
      onServersChanged?.();
      setNotice('已保存 SSH 服务器配置。');
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存服务器失败');
    } finally {
      setBusy(false);
    }
  };

  const deleteServer = async (id: string) => {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await engineCall('ssh.servers.delete', { id });
      if (editId === id) resetServerForm();
      await loadAll();
      onServersChanged?.();
      setNotice('已删除 SSH 服务器。');
    } catch (err) {
      setError(err instanceof Error ? err.message : '删除服务器失败');
    } finally {
      setBusy(false);
    }
  };

  const importConfig = async () => {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const res = await engineCall<{ imported?: SshServer[]; skipped?: number; path?: string }>('ssh.servers.importConfig', {});
      const count = res?.imported?.length ?? 0;
      const skipped = res?.skipped ?? 0;
      await loadAll();
      onServersChanged?.();
      setNotice(`已从 ${res?.path || '~/.ssh/config'} 导入 ${count} 台服务器（跳过 ${skipped} 条通配符或无效项）。`);
    } catch (err) {
      setError(err instanceof Error ? err.message : '导入 ~/.ssh/config 失败');
    } finally {
      setBusy(false);
    }
  };

  const testServer = async (id: string) => {
    setTestingId(id);
    setError('');
    setNotice('');
    try {
      const res = await engineCall<SshCheckResult>('ssh.servers.test', { id });
      await loadAll();
      onServersChanged?.();
      if (res?.ok) {
        setNotice(`连通性测试通过：${res.message}`);
      } else {
        setError(`连通性测试失败：${res?.message || '无法连接'}`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '测试连接失败');
    } finally {
      setTestingId('');
    }
  };

  const createCredential = async () => {
    if (!credLabel.trim()) {
      setError('请填写凭据名称');
      return;
    }
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await engineCall<SshCredential>('ssh.credentials.create', {
        label: credLabel.trim(),
        kind: credKind,
        keyPath: credKind === 'key_file' ? credKeyPath.trim() : undefined,
        privateKey: credKind === 'managed_key' ? credPrivateKey : undefined,
      });
      setCredLabel('');
      setCredPrivateKey('');
      await loadAll();
      setNotice('已保存 SSH 凭据（敏感私钥已托管，仅保留脱敏指纹）。');
    } catch (err) {
      setError(err instanceof Error ? err.message : '创建凭据失败');
    } finally {
      setBusy(false);
    }
  };

  const deleteCredential = async (id: string) => {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await engineCall('ssh.credentials.delete', { id });
      await loadAll();
      setNotice('已删除 SSH 凭据。');
    } catch (err) {
      setError(err instanceof Error ? err.message : '删除凭据失败');
    } finally {
      setBusy(false);
    }
  };

  const revokeLease = async (id: string) => {
    setBusy(true);
    setError('');
    try {
      await engineCall('ssh.leases.revoke', { id });
      await loadAll();
      setNotice('已撤销该 SSH 临时租约。');
    } catch (err) {
      setError(err instanceof Error ? err.message : '撤销租约失败');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="settings-pane">
      <div className="wb-section-head">
        <div>
          <div className="wb-seg" role="tablist" aria-label="SSH 子标签">
            <button type="button" className={subTab === 'servers' ? 'active' : ''} onClick={() => setSubTab('servers')}>
              服务器 ({servers.length})
            </button>
            <button type="button" className={subTab === 'credentials' ? 'active' : ''} onClick={() => setSubTab('credentials')}>
              凭据 ({credentials.length})
            </button>
            <button type="button" className={subTab === 'audit' ? 'active' : ''} onClick={() => setSubTab('audit')}>
              审计日志 ({auditEntries.length})
            </button>
          </div>
        </div>
        <button type="button" className="wb-btn-ghost" disabled={busy} onClick={() => void loadAll()}>
          刷新
        </button>
      </div>

      {error && <div className="wb-error">{error}</div>}
      {notice && <div className="wb-footnote">{notice}</div>}

      {subTab === 'servers' && (
        <>
          <div className="wb-section">
            <div className="wb-section-head">
              <div>
                <h3 className="wb-section-title">已登记服务器</h3>
                <p className="wb-section-sub">在 Bot 授权页可直接勾选以下服务器并分配 read 或 exec 级别权限。</p>
              </div>
              <button type="button" className="wb-btn-ghost" disabled={busy} onClick={() => void importConfig()}>
                从 ~/.ssh/config 导入
              </button>
            </div>

            {servers.length === 0 ? (
              <div className="wb-empty">尚未添加任何 SSH 服务器，可点击「从 ~/.ssh/config 导入」或在下方新增。</div>
            ) : (
              <div className="wb-grant-list">
                {servers.map((sv) => {
                  const cred = sv.credentialId ? credMap.get(sv.credentialId) : undefined;
                  return (
                    <div key={sv.id} className="wb-list-card">
                      <div className="wb-list-card-main">
                        <div>
                          <strong>{sv.name}</strong>{' '}
                          {sv.production && <span className="wb-badge-prod">生产</span>}{' '}
                          {sv.lastCheck && (
                            <span className="wb-badge-auto">
                              {sv.lastCheck.ok ? '连通' : '异常'}
                            </span>
                          )}
                        </div>
                        <div className="wb-footnote">
                          {sv.user ? `${sv.user}@` : ''}
                          {sv.host}:{sv.port}
                          {cred ? ` · 凭据: ${cred.label}` : ' · 默认 ssh-agent'}
                          {sv.notes ? ` · ${sv.notes}` : ''}
                        </div>
                        {sv.lastCheck && (
                          <div className="wb-footnote">
                            最近检测（{formatTime(sv.lastCheck.checkedAt)}）：{sv.lastCheck.message}
                            {sv.lastCheck.fingerprint ? ` · 指纹 ${sv.lastCheck.fingerprint}` : ''}
                          </div>
                        )}
                      </div>
                      <button
                        type="button"
                        className="wb-btn-ghost"
                        disabled={busy || testingId === sv.id}
                        onClick={() => void testServer(sv.id)}
                      >
                        {testingId === sv.id ? '测试中…' : '测试连接'}
                      </button>
                      <button type="button" className="wb-btn-ghost" disabled={busy} onClick={() => startEditServer(sv)}>
                        编辑
                      </button>
                      <button type="button" className="wb-btn-ghost" disabled={busy} onClick={() => void deleteServer(sv.id)}>
                        删除
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <div className="wb-section">
            <div className="wb-section-head">
              <h3 className="wb-section-title">{editId ? '编辑服务器' : '新增服务器'}</h3>
              {editId && (
                <button type="button" className="wb-btn-ghost" onClick={resetServerForm}>
                  取消编辑
                </button>
              )}
            </div>
            <div className="wb-row-2">
              <div className="wb-field">
                <label className="wb-label">名称</label>
                <input
                  className="wb-input"
                  value={svName}
                  onChange={(e) => setSvName(e.target.value)}
                  placeholder="例如 prod-web-01"
                />
              </div>
              <div className="wb-field">
                <label className="wb-label">主机地址 (Host)</label>
                <input
                  className="wb-input"
                  value={svHost}
                  onChange={(e) => setSvHost(e.target.value)}
                  placeholder="10.0.0.12 或 example.com"
                />
              </div>
            </div>
            <div className="wb-row-2">
              <div className="wb-field">
                <label className="wb-label">用户名 (User)</label>
                <input
                  className="wb-input"
                  value={svUser}
                  onChange={(e) => setSvUser(e.target.value)}
                  placeholder="ubuntu / root"
                />
              </div>
              <div className="wb-field">
                <label className="wb-label">端口 (Port)</label>
                <input
                  className="wb-input"
                  value={svPort}
                  onChange={(e) => setSvPort(e.target.value)}
                  placeholder="22"
                />
              </div>
            </div>
            <div className="wb-row-2">
              <div className="wb-field">
                <label className="wb-label">认证凭据</label>
                <select className="wb-select" value={svCredId} onChange={(e) => setSvCredId(e.target.value)}>
                  <option value="">使用系统 ssh-agent</option>
                  {credentials.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.label} ({c.kind})
                    </option>
                  ))}
                </select>
              </div>
              <div className="wb-field">
                <label className="wb-label">备注</label>
                <input
                  className="wb-input"
                  value={svNotes}
                  onChange={(e) => setSvNotes(e.target.value)}
                  placeholder="用途或环境说明"
                />
              </div>
            </div>
            <div className="wb-field">
              <label className="checkbox-inline">
                <input type="checkbox" checked={svProd} onChange={(e) => setSvProd(e.target.checked)} />
                <span>标记为生产环境服务器（所有远程操作均需人工审批，不得自动放行）</span>
              </label>
            </div>
            <button type="button" className="wb-btn-ink" disabled={busy} onClick={() => void saveServer()}>
              {editId ? '更新服务器' : '添加服务器'}
            </button>
          </div>
        </>
      )}

      {subTab === 'credentials' && (
        <>
          <div className="wb-section">
            <h3 className="wb-section-title">已保存凭据</h3>
            <p className="wb-section-sub">托管私钥与密码保存在本机资料目录的 ssh-secrets.json（权限 0600，仅当前用户可读，不写入系统钥匙串），界面与数据库仅展示指纹与脱敏摘要。</p>
            {credentials.length === 0 ? (
              <div className="wb-empty">尚未配置任何凭据。</div>
            ) : (
              <div className="wb-grant-list">
                {credentials.map((c) => (
                  <div key={c.id} className="wb-list-card">
                    <div className="wb-list-card-main">
                      <div>
                        <strong>{c.label}</strong> <span className="wb-badge-auto">{c.kind}</span>
                      </div>
                      <div className="wb-footnote">
                        {c.mask || c.fingerprint || c.storageRef} · 创建于 {formatTime(c.createdAt)}
                      </div>
                    </div>
                    <button type="button" className="wb-btn-ghost" disabled={busy} onClick={() => void deleteCredential(c.id)}>
                      删除
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="wb-section">
            <h3 className="wb-section-title">新增凭据</h3>
            <div className="wb-row-2">
              <div className="wb-field">
                <label className="wb-label">凭据名称</label>
                <input
                  className="wb-input"
                  value={credLabel}
                  onChange={(e) => setCredLabel(e.target.value)}
                  placeholder="例如 默认 Ed25519 私钥"
                />
              </div>
              <div className="wb-field">
                <label className="wb-label">凭据类型</label>
                <select
                  className="wb-select"
                  value={credKind}
                  onChange={(e) => setCredKind(e.target.value as 'key_file' | 'managed_key' | 'agent')}
                >
                  <option value="key_file">本地私钥文件路径 (key_file)</option>
                  <option value="managed_key">粘贴私钥托管至本机凭据文件 (managed_key)</option>
                  <option value="agent">系统 ssh-agent (agent)</option>
                </select>
              </div>
            </div>

            {credKind === 'key_file' && (
              <div className="wb-field">
                <label className="wb-label">私钥文件路径（权限需为 600）</label>
                <input
                  className="wb-input"
                  value={credKeyPath}
                  onChange={(e) => setCredKeyPath(e.target.value)}
                  placeholder="~/.ssh/id_ed25519"
                />
              </div>
            )}

            {credKind === 'managed_key' && (
              <div className="wb-field">
                <label className="wb-label">私钥正文（保存后写入本机凭据文件，界面不再回显）</label>
                <textarea
                  className="wb-textarea"
                  rows={5}
                  value={credPrivateKey}
                  onChange={(e) => setCredPrivateKey(e.target.value)}
                  placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
                />
              </div>
            )}

            {credKind === 'agent' && (
              <p className="wb-footnote">将直接复用本机运行的 ssh-agent 认证，无需单独存放密钥。</p>
            )}

            <button type="button" className="wb-btn-ink" disabled={busy} onClick={() => void createCredential()}>
              保存凭据
            </button>
          </div>
        </>
      )}

      {subTab === 'audit' && (
        <>
          {leases.length > 0 && (
            <div className="wb-section">
              <h3 className="wb-section-title">活跃临时租约（30 分钟有效）</h3>
              <div className="wb-grant-list">
                {leases.map((l) => (
                  <div key={l.id} className="wb-list-card">
                    <div className="wb-list-card-main">
                      <div>
                        <strong>{serverMap.get(l.serverId)?.name || l.serverId}</strong>{' '}
                        <span className="wb-badge-auto">{l.level}</span>
                      </div>
                      <div className="wb-footnote">
                        Bot: {l.botId || '-'} · 过期时间: {formatTime(l.expiresAt)}
                      </div>
                    </div>
                    <button type="button" className="wb-btn-ghost" disabled={busy} onClick={() => void revokeLease(l.id)}>
                      撤销租约
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="wb-section">
            <div className="wb-section-head">
              <h3 className="wb-section-title">命令审计日志</h3>
              <select
                className="wb-select"
                value={auditServerFilter}
                onChange={(e) => {
                  const next = e.target.value;
                  setAuditServerFilter(next);
                }}
              >
                <option value="">全部服务器</option>
                {servers.map((sv) => (
                  <option key={sv.id} value={sv.id}>
                    {sv.name}
                  </option>
                ))}
              </select>
            </div>

            {auditEntries.length === 0 ? (
              <div className="wb-empty">暂无 SSH 审计记录。</div>
            ) : (
              <div className="wb-grant-list">
                {auditEntries.map((entry) => (
                  <div key={entry.id} className="wb-list-card">
                    <div className="wb-list-card-main">
                      <div>
                        <strong>{serverMap.get(entry.serverId)?.name || entry.serverId}</strong>{' '}
                        <span className="wb-badge-auto">
                          退出码 {entry.exitCode === null || entry.exitCode === undefined ? '-' : entry.exitCode}
                        </span>
                      </div>
                      <div className="wb-footnote">
                        <code>{entry.command}</code>
                      </div>
                      <div className="wb-footnote">
                        {formatTime(entry.createdAt)} · Bot: {entry.botId || '-'} · 会话: {entry.sessionId || '-'}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
