// The public configuration is a prepared candidate. Rendering never starts Caddy.
const quote=value=>{
  if(typeof value!=='string'||!value.startsWith('/')||/[\r\n\0]/u.test(value))throw new Error('INVALID_LOCAL_PATH');
  return JSON.stringify(value);
};
const portNumber=value=>{
  if(!Number.isInteger(value)||value<1||value>65535)throw new Error('INVALID_LOCAL_PORT');
  return value;
};
export function renderHttpsEntry({privateTest=null,certificateFiles=null}={}){
  if(privateTest&&certificateFiles)throw new Error('AMBIGUOUS_TLS_CERTIFICATE_SOURCE');
  const bind=privateTest?'127.0.0.1':'0.0.0.0';
  const port=privateTest?portNumber(privateTest.port):443;
  const upstream=privateTest?portNumber(privateTest.upstreamPort):9000;
  const suffix=port===443?'':`:${port}`;
  const localCertificate=privateTest||certificateFiles;
  const credentialPath=(value,name)=>value===`{$CREDENTIALS_DIRECTORY}/${name}`?JSON.stringify(value):quote(value);
  const tls=localCertificate?`tls ${credentialPath(localCertificate.cert,'tls-cert')} ${credentialPath(localCertificate.key,'tls-key')}`:
    'tls {\n    issuer acme {\n      disable_http_challenge\n    }\n  }';
  return `{
  admin off
  persist_config off
  auto_https ${localCertificate?'off':'disable_redirects'}
  grace_period 360s
  log {
    output discard
  }
  servers {
    protocols h1 h2
    strict_sni_host on
    timeouts {
      read_header 15s
      read_body 330s
      read_body_idle 330s
      write 360s
      write_idle 360s
      idle 360s
    }
  }
}
https://dramago.cc${suffix} {
  bind ${bind}
  ${tls}
  reverse_proxy 127.0.0.1:${upstream} {
    header_up Host dramago.cc
    header_up X-Forwarded-Host dramago.cc
    header_up X-Forwarded-Proto https
    header_up -Forwarded
    lb_try_duration 0s
    transport http {
      dial_timeout 5s
      response_header_timeout 360s
      read_timeout 360s
      write_timeout 330s
    }
  }
}
https://www.dramago.cc${suffix} {
  bind ${bind}
  ${tls}
  redir https://dramago.cc{uri} 308
}
`;
}

export function renderHttpsService({caddyPath,preparedDirectory,certificatePath=null,certificateKeyPath=null}){
  if(Boolean(certificatePath)!==Boolean(certificateKeyPath))throw new Error('INCOMPLETE_CERTIFICATE_PATHS');
  for(const value of [caddyPath,preparedDirectory,...(certificateKeyPath?[certificatePath,certificateKeyPath]:[])]){
    if(typeof value!=='string'||!/^\/[a-zA-Z0-9_./-]+$/u.test(value)||value.split('/').includes('..'))throw new Error('INVALID_SERVICE_PATH');
  }
  return `[Unit]
Description=DramaGo HTTPS entry
Wants=network-online.target
After=network-online.target dramago-preview.service
Requires=dramago-preview.service
ConditionPathExists=/etc/dramago/https-release-approved
StartLimitIntervalSec=60
StartLimitBurst=3

[Service]
Type=simple
DynamicUser=true
StateDirectory=dramago-https
WorkingDirectory=${preparedDirectory}
ExecStartPre=${caddyPath} validate --config ${preparedDirectory}/Caddyfile --adapter caddyfile
ExecStart=${caddyPath} run --config ${preparedDirectory}/Caddyfile --adapter caddyfile
${certificateKeyPath?`LoadCredential=tls-cert:${certificatePath}\nLoadCredential=tls-key:${certificateKeyPath}\n`:''}Environment=XDG_DATA_HOME=/var/lib/dramago-https
Environment=XDG_CONFIG_HOME=/var/lib/dramago-https
NoNewPrivileges=true
AmbientCapabilities=CAP_NET_BIND_SERVICE
CapabilityBoundingSet=CAP_NET_BIND_SERVICE
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
PrivateDevices=true
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
UMask=0077
MemoryMax=256M
TasksMax=64
StandardOutput=null
StandardError=null
Restart=on-failure
RestartSec=5
TimeoutStopSec=370

[Install]
WantedBy=multi-user.target
`;
}
