// Remove only the synthetic account owned by this Android smoke run.
const { EXPO_PUBLIC_VELTRIX_API_URL: base, SMOKE_EMAIL: email, SMOKE_PASSWORD: password } = process.env;
if (!base || !/^android-smoke-\d+-\d+@example\.com$/.test(email ?? '') || !password) {
  throw new Error('Invalid Android smoke cleanup configuration.');
}

function post(path, data, bearer) {
  return fetch(new URL(path, base), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Veltrix-Client': 'android',
      ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
    },
    body: JSON.stringify(data),
    redirect: 'error',
    signal: AbortSignal.timeout(60_000),
  });
}

const login = await post('/v1/auth/login', { email, password });
if (login.status !== 401) {
  if (!login.ok) throw new Error(`Could not check the smoke account (HTTP ${login.status}).`);
  const { data } = await login.json();
  if (!data?.session?.token) throw new Error('Missing smoke account session.');
  const deleted = await post('/v1/me/delete', { password }, data.session.token);
  if (!deleted.ok) throw new Error(`Could not delete the smoke account (HTTP ${deleted.status}).`);
}
