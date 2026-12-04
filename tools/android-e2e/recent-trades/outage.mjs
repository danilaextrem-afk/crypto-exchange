import http from 'node:http';

// Preserve the real sandbox for every other request while one public feed is unavailable.
http.createServer((req, res) => {
  if (req.url.split('?')[0] === '/v1/exchange/markets/BTCUSDT/trades') {
    res.writeHead(503).end();
    return;
  }
  const upstream = http.request({ hostname: '127.0.0.1', port: 8080, path: req.url,
    method: req.method, headers: req.headers }, response => {
    res.writeHead(response.statusCode, response.headers);
    response.pipe(res);
  });
  upstream.on('error', () => res.writeHead(502).end());
  req.pipe(upstream);
}).listen(8081, '127.0.0.1');
