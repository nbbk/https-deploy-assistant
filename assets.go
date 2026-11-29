package main

import "embed"

//go:embed web/index.html web/core.js web/app.js web/styles.css
var webFiles embed.FS
