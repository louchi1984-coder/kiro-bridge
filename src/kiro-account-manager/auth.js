// Adapted from chaogei/Kiro-account-manager, AGPL-3.0.
// Pinned source and local changes: upstream/manifest.json.
// Transport is injected so Bridge retains its proxy and stdin-only secrets.
export async function refreshOidcToken(refreshToken, clientId, clientSecret, region, request) {
  const response = await request(region, { clientId, clientSecret, refreshToken, grantType: 'refresh_token' });
  if (response.status !== 200) return { success: false, status: response.status, error: response.body?.error };
  const data = response.body;
  return {
    success: true,
    accessToken: data?.accessToken,
    refreshToken: data?.refreshToken ?? refreshToken,
    expiresIn: data?.expiresIn
  };
}

export async function refreshSocialToken(refreshToken, request) {
  const response = await request('us-east-1', { refreshToken }, 'social');
  if (response.status !== 200) return { success: false, status: response.status, error: response.body?.error };
  const data = response.body;
  return {
    success: true,
    accessToken: data?.accessToken,
    refreshToken: data?.refreshToken ?? refreshToken,
    expiresIn: data?.expiresIn,
    // Unlike the IDE store, CLI requires this field. Retain it from the server.
    profileArn: data?.profileArn
  };
}

export function refreshTokenByMethod(token, clientId, clientSecret, region = 'us-east-1', authMethod, request) {
  if (authMethod === 'social') return refreshSocialToken(token, request);
  return refreshOidcToken(token, clientId, clientSecret, region, request);
}
