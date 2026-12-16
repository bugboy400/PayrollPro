param(
  [switch]$DeployMigrations
)

$ErrorActionPreference = 'Stop'
$ProjectRoot = Split-Path -Parent $PSScriptRoot
Write-Host 'PayrollPro setup and validation' -ForegroundColor Cyan
Write-Host "Project: $ProjectRoot"
Write-Host "Node: $(node --version)"
Write-Host "npm : $(npm --version)"

$backendEnv = Join-Path $ProjectRoot 'backend/.env'
$frontendEnv = Join-Path $ProjectRoot 'frontend/.env'
if (-not (Test-Path $backendEnv)) {
  Copy-Item (Join-Path $ProjectRoot 'backend/.env.example') $backendEnv
  Write-Host 'Created backend/.env. Set DATABASE_URL, JWT_SECRET and SMTP settings before running.' -ForegroundColor Yellow
}
if (-not (Test-Path $frontendEnv)) {
  Copy-Item (Join-Path $ProjectRoot 'frontend/.env.example') $frontendEnv
}

Push-Location (Join-Path $ProjectRoot 'backend')
try {
  npm ci
  npx prisma validate
  npx prisma generate
  if ($DeployMigrations) {
    Write-Host 'WARNING: Back up PostgreSQL and test this migration chain against a disposable database first.' -ForegroundColor Yellow
    $confirmation = Read-Host 'Type DEPLOY to apply committed migrations to DATABASE_URL'
    if ($confirmation -eq 'DEPLOY') { npx prisma migrate deploy }
    else { Write-Host 'Migration deployment skipped.' -ForegroundColor Yellow }
  }
  npm test
} finally { Pop-Location }

Push-Location (Join-Path $ProjectRoot 'frontend')
try {
  npm ci
  npm run build
} finally { Pop-Location }

Write-Host ''
Write-Host 'Dependency, schema and build checks completed.' -ForegroundColor Green
Write-Host 'No seed script was run. Do not seed a database containing company data.' -ForegroundColor Yellow
Write-Host 'Start backend:  cd backend; npm run dev'
Write-Host 'Start frontend: cd frontend; npm run dev'
