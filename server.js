const path = require('path');
const express = require('express');
const app = require('./api/index');

const PORT = process.env.PORT || 3000;
app.use(express.static(path.join(__dirname, 'public')));

app.get('/admin', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'admin.html'));
});

app.get('/', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, () => {
  console.log(`Outreach Web App running on http://localhost:${PORT}`);
});
