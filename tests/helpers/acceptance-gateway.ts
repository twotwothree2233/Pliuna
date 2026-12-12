export function acceptanceGatewayUrl() {
  const port = process.env.PLIUNA_LIVE_GATEWAY_PORT ?? '3425'
  if (!/^[1-9]\d{0,4}$/u.test(port) || Number(port) > 65535) throw Error('Invalid PLIUNA_LIVE_GATEWAY_PORT')
  return `http://127.0.0.1:${port}/v1`
}
