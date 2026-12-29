package static

import "embed"

//go:embed index.html boot.js app.css app.js vendor/*
var FS embed.FS
