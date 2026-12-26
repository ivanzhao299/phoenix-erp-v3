import { useState } from 'react';
import { request } from './client';

export default function Login({ reload }: { reload: () => Promise<void> }) {
  const [mode, setMode] = useState<'login' | 'begin' | 'enroll' | 'recovery'>('login');
  const [login, setLogin] = useState('');
  const [ticket, setTicket] = useState('');
  const [password, setPassword] = useState('');
  const [otp, setOtp] = useState('');
  const [secret, setSecret] = useState('');
  const [recovery, setRecovery] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const enroll = mode === 'enroll' || mode === 'begin';
  async function submit() {
    setBusy(true);
    setError('');
    try {
      if (mode === 'begin') {
        const result = await request('begin', { login, ticket });
        setSecret(result.secret);
        setMode('enroll');
      } else if (mode === 'enroll') {
        const result = await request('enroll', { login, ticket, password, otp });
        setRecovery(result.recovery);
        setSecret('');
        setOtp('');
        setPassword('');
        setTicket('');
        setMode('login');
      } else {
        await request('login', { login, password, ...(mode === 'recovery' ? { recovery: otp } : { otp }) });
        await reload();
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : '无法连接服务');
    } finally {
      setBusy(false);
    }
  }
  return (
    <main className="login">
      <section>
        <div className="mark">金</div>
        <p>金凤凰 ERP　/　组织与档案</p>
        <h1>{enroll ? '激活账号' : mode === 'recovery' ? '使用恢复码' : '登录工作台'}</h1>
        {recovery ? (
          <div className="note">
            <b>请妥善保管一次性恢复码</b>
            <code>{recovery}</code>
            <p>请等待动态码更新后登录。</p>
            <button onClick={() => setRecovery('')}>已安全保存</button>
          </div>
        ) : (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void submit();
            }}
          >
            <label>
              登录名
              <input
                required
                autoComplete="username"
                value={login}
                onChange={(e) => setLogin(e.target.value)}
              />
            </label>
            {enroll && (
              <label>
                一次性邀请码
                <input type="password" required value={ticket} onChange={(e) => setTicket(e.target.value)} />
              </label>
            )}
            {secret && (
              <div className="note">
                在验证器中手动添加此密钥，每 30 秒更新。<code>{secret}</code>
              </div>
            )}
            {mode !== 'begin' && (
              <>
                <label>
                  {enroll ? '设置密码（至少 12 位）' : '密码'}
                  <input
                    type="password"
                    autoComplete={enroll ? 'new-password' : 'current-password'}
                    required
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                  />
                </label>
                <label>
                  {mode === 'recovery' ? '一次性恢复码' : '动态验证码'}
                  <input
                    autoComplete="one-time-code"
                    required
                    value={otp}
                    onChange={(e) => setOtp(e.target.value)}
                  />
                </label>
              </>
            )}
            {error && (
              <p role="alert" className="bad">
                {error}
              </p>
            )}
            <button disabled={busy} className="main">
              {mode === 'begin' ? '绑定验证器' : mode === 'enroll' ? '完成激活' : '登录'}
            </button>
          </form>
        )}
        {!recovery && (
          <footer>
            {mode !== 'login' && (
              <button
                onClick={() => {
                  setMode('login');
                  setSecret('');
                  setError('');
                }}
              >
                返回登录
              </button>
            )}
            {mode === 'login' && (
              <>
                <button onClick={() => setMode('begin')}>首次激活</button>
                <button onClick={() => setMode('recovery')}>恢复登录</button>
              </>
            )}
            {mode === 'begin' && <button onClick={() => setMode('enroll')}>已绑定，继续激活</button>}
          </footer>
        )}
      </section>
    </main>
  );
}
