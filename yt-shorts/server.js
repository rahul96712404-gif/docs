const express = require('express');
const morgan = require('morgan');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const { jobs, processVideoToShorts } = require('./processor');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(morgan('dev'));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

const publicDir = path.join(__dirname, 'public');
const clipsDir = path.join(__dirname, 'clips');
const tmpDir = path.join(__dirname, 'tmp');

for (const dir of [publicDir, clipsDir, tmpDir]) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

app.use('/clips', express.static(clipsDir, { maxAge: '1h' }));
app.use(express.static(publicDir, { maxAge: '5m' }));

app.get('/health', (_req, res) => res.json({ ok: true }));

app.post('/api/process', async (req, res) => {
  try {
    const { url } = req.body || {};
    if (!url || typeof url !== 'string') {
      return res.status(400).json({ error: 'Missing url' });
    }
    const job = jobs.create({ videoUrl: url });
    // kick off async processing
    setImmediate(() => {
      processVideoToShorts(job, { tmpDir, clipsDir }).catch(err => {
        jobs.update(job.id, { state: 'failed', error: err.message || String(err) });
      });
    });

    return res.json({ id: job.id });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Internal error' });
  }
});

app.get('/api/status/:id', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'Not found' });
  return res.json({
    id: job.id,
    state: job.state,
    progress: job.progress,
    note: job.note,
    error: job.error,
    clips: job.clips || [],
  });
});

app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});
