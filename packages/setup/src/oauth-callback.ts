import http from "node:http";

// Spins up a minimal one-shot HTTP server that captures the OAuth `code`
// query param from the redirect and resolves with it.
export function captureOAuthCode(redirectUri: string): Promise<string> {
  const url = new URL(redirectUri);
  const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
  const pathname = url.pathname || "/";

  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      if (!req.url) {
        res.statusCode = 400;
        res.end("missing url");
        return;
      }
      const reqUrl = new URL(req.url, `http://localhost:${port}`);
      if (reqUrl.pathname !== pathname) {
        res.statusCode = 404;
        res.end("not found");
        return;
      }
      const code = reqUrl.searchParams.get("code");
      const error = reqUrl.searchParams.get("error");
      if (error) {
        res.statusCode = 400;
        res.end(`OAuth error: ${error}`);
        server.close();
        reject(new Error(`OAuth error: ${error}`));
        return;
      }
      if (!code) {
        res.statusCode = 400;
        res.end("missing code");
        return;
      }
      res.statusCode = 200;
      res.setHeader("content-type", "text/html");
      res.end(
        "<html><body><h2>Authorized.</h2><p>You can close this tab.</p></body></html>",
      );
      server.close();
      resolve(code);
    });

    server.on("error", reject);
    server.listen(port, () => {
      /* listening */
    });
  });
}
