const samples = [
  ['Studio Kick 04','Punchy · 48 Hz','★'], ['Maple 22 Tight','Natural · 54 Hz','★'],
  ['Sub Kick Clean','Deep · 42 Hz',''], ['Vintage Kick 03','Warm · 61 Hz',''],
  ['Arena Kick 01','Large · 50 Hz','★'], ['Dry Beater 07','Clicky · 72 Hz',''],
  ['Modern Kick 12','Processed · 58 Hz',''], ['Felt Kick Soft','Round · 46 Hz','']
];

const bars = document.querySelector('#waveBars');
for (let i = 0; i < 150; i++) {
  const bar = document.createElement('i');
  const pulse = [15, 37, 58, 82, 105, 127, 145].some(p => Math.abs(i - p) < 4);
  bar.style.height = `${pulse ? 28 + Math.random() * 105 : 5 + Math.random() * 22}px`;
  bars.append(bar);
}

const markerHost = document.querySelector('#hitMarkers');
[10,18,27,36,44,53,62,70,79,88,96].forEach((left, index) => {
  const marker = document.createElement('button');
  marker.className = `hit${index === 3 ? ' selected' : ''}`;
  marker.style.left = `${left}%`;
  marker.title = `Detected kick ${index + 1}`;
  marker.addEventListener('click', () => {
    document.querySelectorAll('.hit').forEach(hit => hit.classList.remove('selected'));
    marker.classList.add('selected');
  });
  markerHost.append(marker);
});

function thumb() { return '<div class="sample-thumb"><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i></div>'; }
function renderSamples(filter = '') {
  const host = document.querySelector('#sampleList');
  host.innerHTML = '';
  samples.filter(s => s[0].toLowerCase().includes(filter.toLowerCase())).forEach((sample, index) => {
    const row = document.createElement('button');
    row.className = `sample-row${sample[0] === document.querySelector('#selectedName').textContent ? ' selected' : ''}`;
    row.innerHTML = `<span class="audition">▶</span>${thumb()}<span class="sample-info"><strong>${sample[0]}</strong><small>${sample[1]}</small></span><span class="star ${sample[2] ? 'on' : ''}">${sample[2] || '☆'}</span>`;
    row.addEventListener('click', e => {
      if (e.target.classList.contains('star')) { e.stopPropagation(); e.target.classList.toggle('on'); e.target.textContent = e.target.classList.contains('on') ? '★' : '☆'; return; }
      document.querySelector('#selectedName').textContent = sample[0];
      renderSamples(document.querySelector('#sampleSearch').value);
    });
    host.append(row);
  });
}
renderSamples();

document.querySelector('#sampleSearch').addEventListener('input', e => renderSamples(e.target.value));
[['hzRange','hzOut',' Hz'],['widthRange','widthOut',' Hz'],['sensitivity','sensitivityOut','%'],['bleed','bleedOut','%'],['ghost','ghostOut','%']].forEach(([id,out,unit]) => {
  document.querySelector(`#${id}`).addEventListener('input', e => document.querySelector(`#${out}`).textContent = `${e.target.value}${unit}`);
});
document.querySelector('#mixRange').addEventListener('input', e => document.querySelector('#mixOut').textContent = `${e.target.value}% replacement`);
document.querySelector('#focusToggle').addEventListener('change', e => document.querySelector('#focusControls').classList.toggle('disabled', !e.target.checked));
document.querySelector('#listenButton').addEventListener('click', e => { e.currentTarget.classList.toggle('active'); e.currentTarget.textContent = e.currentTarget.classList.contains('active') ? '■ Stop listening' : '◉ Listen to focus'; });
document.querySelector('#playButton').addEventListener('click', e => {
  const playing = e.currentTarget.classList.toggle('playing');
  e.currentTarget.innerHTML = playing ? '<span>■</span> Stop' : '<span>▶</span> Preview';
  const head = document.querySelector('.playhead'); head.style.left = playing ? '86%' : '31%';
});
document.querySelectorAll('.step').forEach(step => step.addEventListener('click', () => {
  document.querySelectorAll('.step').forEach(s => s.classList.remove('active')); step.classList.add('active');
  document.querySelector(`#${step.dataset.target}`).scrollIntoView({behavior:'smooth', block:'center'});
}));
