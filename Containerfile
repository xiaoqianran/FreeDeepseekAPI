FROM docker.io/library/node:22-alpine

ENV NODE_ENV=production \
    BACKEND=deepseek \
    HOST=0.0.0.0 \
    PORT=9655 \
    NON_INTERACTIVE=1 \
    DEEPSEEK_AUTH_PATH=/run/secrets/deepseek-auth.json \
    PROXY_API_KEY_FILE=/run/secrets/proxy-api-key \
    REQUIRE_PROXY_API_KEY=1

WORKDIR /app

# FreeDeepseekAPI 没有 npm 依赖。只复制非交互代理所需的文件；
# 浏览器 auth 助手和登录凭证留在宿主机上。
COPY --chown=1000:1000 package.json server.js ./
COPY --chown=1000:1000 lib/pow.js lib/env.js ./lib/

USER 1000:1000

EXPOSE 9655

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD ["node", "-e", "const http=require('http');const req=http.get({host:'127.0.0.1',port:process.env.PORT||9655,path:'/health'},res=>{res.resume();process.exit(res.statusCode===200?0:1)});req.on('error',()=>process.exit(1));req.setTimeout(4000,()=>{req.destroy();process.exit(1)})"]

CMD ["node", "server.js"]
