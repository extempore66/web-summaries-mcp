// This is not used anywhere in this web app, it is just a CLI NodeJS script which can be called
//. as a command from any terminal with the youtube videoid and output directory for downloading 
// and saving the transcript respectively  

import fs from 'fs';
import path from 'path';
import { fetchTranscript, entriesToText } from './transcript_core.js';

const VIDEO_ID = process.argv[2];
const OUTPUT_DIR = process.argv[3];

(async () => {
  try {
    console.log(`Fetching transcript for video: ${VIDEO_ID}`);
    const { entries, language } = await fetchTranscript(VIDEO_ID);
    console.log(`Language: ${language}, ${entries.length} entries`);
    const output = entriesToText(entries);
    const outPath = path.join(OUTPUT_DIR, `${VIDEO_ID}.txt`);
    fs.writeFileSync(outPath, output, 'utf8');
    console.log(`Saved to ${outPath}`);
  } catch (err) {
    console.error('Error:', err.message);
    process.exit(1);
  }
})();
