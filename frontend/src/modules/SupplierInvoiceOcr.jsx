import React, { useEffect, useRef, useState } from 'react';
import { parseSupplierInvoiceText, supplierInvoiceOcrScore } from '../utils/supplierInvoiceOcr.js';

const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_OCR_DIMENSION = 2400;
const MIN_OCR_DIMENSION = 1800;

async function loadImageBitmap(file) {
  if (typeof createImageBitmap === 'function') {
    try {
      return await createImageBitmap(file, { imageOrientation: 'from-image' });
    } catch {
      return createImageBitmap(file);
    }
  }

  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    await new Promise((resolve, reject) => {
      image.onload = resolve;
      image.onerror = reject;
      image.src = url;
    });
    return image;
  } finally {
    URL.revokeObjectURL(url);
  }
}

function canvasToBlob(canvas) {
  return new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
}

async function preprocessImage(file) {
  const bitmap = await loadImageBitmap(file);
  try {
    const sourceWidth = bitmap.width;
    const sourceHeight = bitmap.height;
    if (!sourceWidth || !sourceHeight) return file;

    const longest = Math.max(sourceWidth, sourceHeight);
    let scale = 1;
    if (longest > MAX_OCR_DIMENSION) scale = MAX_OCR_DIMENSION / longest;
    if (longest < MIN_OCR_DIMENSION) scale = Math.min(2.5, MIN_OCR_DIMENSION / longest);

    const border = 24;
    const width = Math.max(1, Math.round(sourceWidth * scale));
    const height = Math.max(1, Math.round(sourceHeight * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width + border * 2;
    canvas.height = height + border * 2;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) return file;

    context.fillStyle = '#fff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = 'high';
    context.drawImage(bitmap, border, border, width, height);

    const imageData = context.getImageData(0, 0, canvas.width, canvas.height);
    const { data } = imageData;
    const histogram = new Uint32Array(256);
    let sampled = 0;
    for (let index = 0; index < data.length; index += 16) {
      const gray = Math.round(data[index] * 0.299 + data[index + 1] * 0.587 + data[index + 2] * 0.114);
      histogram[gray] += 1;
      sampled += 1;
    }

    const percentile = (ratio) => {
      const target = sampled * ratio;
      let seen = 0;
      for (let value = 0; value < histogram.length; value += 1) {
        seen += histogram[value];
        if (seen >= target) return value;
      }
      return 255;
    };
    // Étirement doux du contraste : on ignore les pixels extrêmes pour ne pas
    // transformer un reflet ou une ombre en texte noir illisible.
    const low = Math.min(percentile(0.01), 200);
    const high = Math.max(percentile(0.99), low + 40);
    const factor = 255 / (high - low);

    for (let index = 0; index < data.length; index += 4) {
      const gray = data[index] * 0.299 + data[index + 1] * 0.587 + data[index + 2] * 0.114;
      const adjusted = Math.max(0, Math.min(255, Math.round((gray - low) * factor)));
      data[index] = adjusted;
      data[index + 1] = adjusted;
      data[index + 2] = adjusted;
      data[index + 3] = 255;
    }
    context.putImageData(imageData, 0, 0);
    return (await canvasToBlob(canvas)) || file;
  } finally {
    if (typeof bitmap.close === 'function') bitmap.close();
  }
}

export default function SupplierInvoiceOcr({ onExtract }) {
  const [file, setFile] = useState(null);
  const [previewUrl, setPreviewUrl] = useState('');
  const [status, setStatus] = useState('');
  const [warnings, setWarnings] = useState([]);
  const [progress, setProgress] = useState(0);
  const [reading, setReading] = useState(false);
  const passLabelRef = useRef('Lecture de la photo');

  useEffect(() => {
    if (!file) {
      setPreviewUrl('');
      return undefined;
    }
    const url = URL.createObjectURL(file);
    setPreviewUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);

  const selectFile = (event) => {
    const selected = event.target.files?.[0] || null;
    event.target.value = '';
    setWarnings([]);
    if (!selected) return;
    if (!['image/jpeg', 'image/png'].includes(selected.type)) {
      setFile(null);
      setStatus('Choisissez une image JPG ou PNG.');
      return;
    }
    if (selected.size > MAX_IMAGE_BYTES) {
      setFile(null);
      setStatus('La photo doit faire moins de 8 Mo.');
      return;
    }
    setFile(selected);
    setProgress(0);
    setStatus('Photo prête à être lue.');
  };

  const readImage = async () => {
    if (!file || reading) return;
    setReading(true);
    setWarnings([]);
    setProgress(0);
    setStatus('Préparation de la photo sur cet appareil…');

    let worker;
    try {
      const prepared = await preprocessImage(file).catch(() => file);
      setStatus('Chargement du moteur OCR français…');
      const { createWorker } = await import('tesseract.js');
      worker = await createWorker('fra', 1, {
        logger: (message) => {
          if (message.status === 'recognizing text') {
            const percent = Math.round((message.progress || 0) * 100);
            setProgress(percent);
            setStatus(`${passLabelRef.current}… ${percent} %`);
          }
        }
      });

      const recognize = async (image, pageSegmentationMode, label) => {
        passLabelRef.current = label;
        setProgress(0);
        await worker.setParameters({
          tessedit_pageseg_mode: String(pageSegmentationMode),
          preserve_interword_spaces: '1',
          user_defined_dpi: '300'
        });
        const result = await worker.recognize(image);
        return parseSupplierInvoiceText(result.data.text);
      };

      // Première lecture optimisée pour une facture. Une seconde lecture,
      // sur la photo d’origine et en segmentation automatique, n’est lancée
      // que si des champs manquent ou si les totaux ne concordent pas.
      let extracted = await recognize(prepared, 6, 'Lecture de la photo');
      if (supplierInvoiceOcrScore(extracted) < 13) {
        const retry = await recognize(file, 3, 'Seconde lecture de contrôle');
        if (supplierInvoiceOcrScore(retry) > supplierInvoiceOcrScore(extracted)) extracted = retry;
      }
      if (supplierInvoiceOcrScore(extracted) <= 7 && prepared !== file) {
        const retry = await recognize(prepared, 4, 'Lecture en colonne de contrôle');
        if (supplierInvoiceOcrScore(retry) > supplierInvoiceOcrScore(extracted)) extracted = retry;
      }

      onExtract(extracted);
      setWarnings(extracted.avertissements || []);
      setProgress(100);
      setStatus(extracted.avertissements?.length
        ? 'Lecture terminée. Vérifiez les champs signalés avant d’enregistrer et de comptabiliser.'
        : 'Lecture terminée. Vérifiez chaque champ avant d’enregistrer et de comptabiliser.');
    } catch (error) {
      console.error('Erreur OCR facture fournisseur:', error);
      setStatus('La lecture a échoué. Reprenez une photo nette, bien éclairée et sans reflet, ou saisissez les champs manuellement.');
    } finally {
      if (worker) await worker.terminate().catch(() => {});
      setReading(false);
    }
  };

  return (
    <section style={{ border: '1px solid #d9e2ec', borderRadius: 8, padding: 14, marginBottom: 16, background: '#f8fbff' }}>
      <h4 style={{ margin: '0 0 8px' }}>Lire une facture par photo</h4>
      <p style={{ margin: '0 0 12px', color: '#52606d', fontSize: 13 }}>
        La photo est préparée et lue sur cet appareil, sans service IA ni envoi de l’image. Le moteur OCR français se télécharge au premier usage; la photo n’est pas conservée dans le dossier. Les champs reconnus préremplissent le formulaire, sans enregistrement automatique.
      </p>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'center' }}>
        <label style={{ display: 'inline-flex', alignItems: 'center', minHeight: 40, padding: '0 12px', background: '#fff', border: '1px solid #9fb3c8', borderRadius: 6, cursor: 'pointer' }}>
          Choisir ou prendre une photo
          <input
            type="file"
            accept="image/jpeg,image/png"
            capture="environment"
            onChange={selectFile}
            style={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', clip: 'rect(0,0,0,0)' }}
          />
        </label>
        <button type="button" onClick={readImage} disabled={!file || reading} style={{ minHeight: 40, padding: '0 14px', border: 0, borderRadius: 6, color: '#fff', background: reading || !file ? '#829ab1' : '#1976d2', cursor: reading || !file ? 'not-allowed' : 'pointer' }}>
          {reading ? 'Lecture…' : 'Lire la facture'}
        </button>
        {file && <span style={{ color: '#52606d', fontSize: 13 }}>{file.name}</span>}
      </div>
      {previewUrl && (
        <img src={previewUrl} alt="Aperçu local de la facture" style={{ display: 'block', maxWidth: 240, maxHeight: 220, objectFit: 'contain', marginTop: 12, borderRadius: 4 }} />
      )}
      {reading && (
        <progress max="100" value={progress} style={{ display: 'block', width: '100%', marginTop: 12 }} />
      )}
      {status && <p role="status" style={{ margin: '10px 0 0', color: '#334e68', fontSize: 13 }}>{status}</p>}
      {warnings.length > 0 && (
        <div role="alert" style={{ marginTop: 10, padding: 10, border: '1px solid #e5c07b', borderRadius: 6, background: '#fff8e6', color: '#6b4e00', fontSize: 13 }}>
          <strong>À vérifier avant l’enregistrement :</strong>
          <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>
            {warnings.map((warning) => <li key={`${warning.code}-${warning.champ}`}>{warning.message}</li>)}
          </ul>
        </div>
      )}
    </section>
  );
}
