/*
 * Lampa: статистика вбудованого плеєра (якість, швидкість, бітрейт, буфер, кадри).
 * Показати/сховати: кнопка на панелі плеєра або жовта кнопка пульта.
 * ES5, щоб працювало на старих Tizen.
 */
(function () {
    'use strict';

    var STORE = 'stats_overlay_visible';
    var YELLOW = 405;

    function init() {
        var box, button, timer, statTimer;
        var work = null;        // дані поточного відтворення
        var hls = null;         // останній екземпляр hls.js
        var torrent = null;     // остання відповідь TorrServer
        var last = null;        // попередній замір
        var xhr = null;

        function visible() {
            var v = Lampa.Storage.get(STORE, 'true');
            return v !== false && v !== 'false';
        }

        function apply() {
            if (box) box.style.display = visible() ? 'block' : 'none';
            if (button) button.css('opacity', visible() ? 1 : 0.4);
        }

        function toggle() {
            Lampa.Storage.set(STORE, visible() ? 'false' : 'true');
            apply();
        }

        // hls.js створюється всередині Lampa, тому перехоплюємо attachMedia
        function hookHls() {
            var H = window.Hls;
            if (!H || !H.prototype || !H.prototype.attachMedia || H.prototype.__stats) return;

            var original = H.prototype.attachMedia;

            H.prototype.attachMedia = function (media) {
                hls = this;
                this.__statsMedia = media;
                return original.apply(this, arguments);
            };
            H.prototype.__stats = true;
        }

        /* ---------- TorrServer ---------- */

        function statUrl(url) {
            if (!url || !/\/stream\b/.test(url) || !/[?&]link=/.test(url)) return '';

            var flag = /([?&])(play|preload)(?=&|$)/;

            return flag.test(url) ? url.replace(flag, '$1stat') : url + '&stat';
        }

        function pollTorrent() {
            var url = work ? statUrl(work.url) : '';
            if (!url || xhr) return;

            var request = new XMLHttpRequest();
            xhr = request;

            function done() {
                if (xhr === request) xhr = null;
            }

            request.open('GET', url, true);
            request.timeout = 2000;
            request.onload = function () {
                if (xhr === request) {
                    try {
                        torrent = JSON.parse(request.responseText);
                    } catch (e) {
                        torrent = null;
                    }
                }
                done();
            };
            request.onerror = request.ontimeout = function () {
                if (xhr === request) torrent = null;
                done();
            };
            request.send();
        }

        /* ---------- заміри ---------- */

        function quality(w, h) {
            if (w >= 3200 || h >= 1800) return '4K';
            if (w >= 2200 || h >= 1300) return '1440p';
            if (w >= 1800 || h >= 1000) return '1080p';
            if (w >= 1200 || h >= 700) return '720p';
            return h + 'p';
        }

        function mbit(bps) {
            return (bps / 1e6).toFixed(bps < 1e7 ? 2 : 1) + ' Мбіт/с';
        }

        function bufferInfo(video) {
            var ranges = video.buffered;
            var now = video.currentTime;
            var i;

            if (!ranges) return null;

            for (i = 0; i < ranges.length; i++) {
                if (ranges.start(i) <= now + 0.5 && ranges.end(i) >= now) {
                    return { end: ranges.end(i), ahead: ranges.end(i) - now };
                }
            }

            return null;
        }

        function frames(video) {
            if (video.getVideoPlaybackQuality) {
                var q = video.getVideoPlaybackQuality();
                return { total: q.totalVideoFrames, dropped: q.droppedVideoFrames };
            }

            if (typeof video.webkitDecodedFrameCount === 'number') {
                return { total: video.webkitDecodedFrameCount, dropped: video.webkitDroppedFrameCount };
            }

            return null;
        }

        // Рідний плеєр Tizen (AVPlay)
        function avplayInfo() {
            var result = {};

            try {
                var list = webapis.avplay.getCurrentStreamInfo();

                for (var i = 0; i < list.length; i++) {
                    if (list[i].type === 'VIDEO') {
                        var extra = JSON.parse(list[i].extra_info);
                        result.bitrate = parseInt(extra.Bit_rate, 10) || 0;
                        result.codec = extra.fourCC || '';
                    }
                }
            } catch (e) {}

            try {
                result.bandwidth = parseInt(webapis.avplay.getStreamingProperty('CURRENT_BANDWIDTH'), 10) || 0;
            } catch (e) {}

            return result;
        }

        function measure() {
            var video = Lampa.PlayerVideo.video();
            if (!video) return null;

            var isAv = video.tagName === 'OBJECT';
            var now = Date.now();
            var prev = last && last.video === video ? last : null;
            var dt = prev ? (now - prev.time) / 1000 : 0;
            var buf = isAv ? null : bufferInfo(video);
            var frm = isAv ? null : frames(video);
            var bytes = (video.webkitVideoDecodedByteCount || 0) + (video.webkitAudioDecodedByteCount || 0);
            var level = null;
            var bitrate = 0, speed = null, approx = false, fps = null, codec = '';

            if (hls && hls.__statsMedia === video && hls.levels) {
                level = hls.levels[hls.currentLevel] || (hls.levels.length === 1 ? hls.levels[0] : null);
            }

            if (dt > 0 && bytes > prev.bytes) bitrate = (bytes - prev.bytes) * 8 / dt;
            // згладжуємо, щоб цифри не стрибали
            if (bitrate && prev && prev.bitrate) bitrate = prev.bitrate * 0.7 + bitrate * 0.3;
            var measured = bitrate;

            if (level) {
                if (level.bitrate) bitrate = level.bitrate;
                codec = level.videoCodec || '';
            }

            if (frm && dt > 0 && frm.total >= prev.frames) fps = (frm.total - prev.frames) / dt;

            if (isAv) {
                var av = avplayInfo();
                if (av.bitrate) bitrate = av.bitrate;
                if (av.bandwidth) speed = av.bandwidth;
                codec = av.codec || '';
            }

            if (torrent && statUrl(work && work.url)) {
                speed = (torrent.download_speed || 0) * 8; // байти/с -> біти/с
            } else if (level && hls.bandwidthEstimate) {
                speed = hls.bandwidthEstimate;
            } else if (speed === null && buf && bitrate && dt > 0 && prev.end !== null) {
                // оцінка для прямих файлів: скільки секунд відео докачано за секунду
                var grown = buf.end - prev.end;

                if (grown >= 0 && grown < 120) {
                    speed = grown * bitrate / dt;
                    if (prev.speed !== null) speed = prev.speed * 0.7 + speed * 0.3;
                    approx = true;
                }
            }

            last = {
                video: video,
                time: now,
                bytes: bytes,
                bitrate: measured,
                frames: frm ? frm.total : 0,
                end: buf ? buf.end : null,
                speed: approx ? speed : null
            };

            return {
                width: video.videoWidth || 0,
                height: video.videoHeight || 0,
                speed: speed,
                approx: approx,
                bitrate: bitrate,
                buffer: buf ? buf.ahead : null,
                fps: fps,
                frames: frm,
                codec: codec,
                player: isAv ? 'Tizen (AVPlay)' : (level ? 'HTML5 + HLS' : 'HTML5')
            };
        }

        /* ---------- вивід ---------- */

        function row(name, value) {
            var line = document.createElement('div');
            var label = document.createElement('span');
            var text = document.createElement('span');

            line.className = 'lstats__row';
            label.className = 'lstats__name';
            label.textContent = name;
            text.textContent = value;
            line.appendChild(label);
            line.appendChild(text);
            box.appendChild(line);
        }

        function draw() {
            if (!box || !visible()) return;

            var s = measure();
            if (!s) return;

            box.textContent = '';

            row('Якість', s.width ? quality(s.width, s.height) + ' (' + s.width + '×' + s.height + ')' : '—');
            row('Швидкість', s.speed === null ? '—' :
                (s.approx ? '≈ ' : '') + mbit(s.speed) + ' · ' + (s.speed / 8e6).toFixed(2) + ' МБ/с');
            row('Бітрейт', s.bitrate ? mbit(s.bitrate) : '—');
            row('Буфер', s.buffer === null ? '—' : s.buffer.toFixed(1) + ' с');
            row('Кадри/с', s.fps === null ? '—' : String(Math.round(s.fps)));
            row('Пропущено', s.frames ? s.frames.dropped + ' з ' + s.frames.total : '—');
            if (s.codec) row('Кодек', s.codec);

            if (torrent && statUrl(work && work.url)) {
                row('Піри', (torrent.active_peers || 0) + ' / ' + (torrent.total_peers || 0));
                row('Сіди', String(torrent.connected_seeders || 0));
            }

            row('Плеєр', s.player);
        }

        function stop() {
            clearInterval(timer);
            clearInterval(statTimer);
            if (xhr) {
                var request = xhr;
                xhr = null;
                request.abort();
            }
            torrent = null;
            last = null;
            work = null;
            if (box) box.textContent = '';
        }

        function start(data) {
            stop();
            work = data;
            hls = null;
            hookHls();
            Lampa.Player.render().append(box);
            apply();
            timer = setInterval(draw, 1000);
            statTimer = setInterval(pollTorrent, 2000);
            pollTorrent();
        }

        /* ---------- інтерфейс ---------- */

        var style = document.createElement('style');
        style.textContent =
            '.lstats{position:absolute;top:9em;right:1.5em;z-index:5;min-width:19em;padding:.8em 1em;' +
            'border-radius:.5em;background:rgba(0,0,0,.65);color:#fff;font-size:1em;line-height:1.5;pointer-events:none}' +
            '.lstats:empty{display:none!important}' +
            '.lstats__row{display:-webkit-box;display:flex;-webkit-box-pack:justify;justify-content:space-between}' +
            '.lstats__name{opacity:.6;margin-right:1.5em}';
        document.head.appendChild(style);

        box = document.createElement('div');
        box.className = 'lstats';

        button = $('<div class="player-panel__stats button selector" title="Статистика">' +
            '<svg width="25" height="23" viewBox="0 0 25 23" fill="currentColor" xmlns="http://www.w3.org/2000/svg">' +
            '<rect x="1" y="12" width="6" height="11" rx="1"/><rect x="10" width="6" height="23" rx="1"/>' +
            '<rect x="19" y="7" width="6" height="16" rx="1"/></svg></div>');
        button.on('hover:enter', toggle);
        Lampa.PlayerPanel.render().find('.player-panel__right').prepend(button);
        apply();

        Lampa.Player.listener.follow('start', start);
        Lampa.Player.listener.follow('destroy', stop);

        try {
            tizen.tvinputdevice.registerKey('ColorF2Yellow');
        } catch (e) {}

        document.addEventListener('keydown', function (e) {
            if (e.keyCode === YELLOW && work) toggle();
        });
    }

    function wait() {
        if (window.Lampa && window.$ && Lampa.Player && Lampa.PlayerPanel && Lampa.PlayerVideo && Lampa.Storage) init();
        else setTimeout(wait, 500);
    }

    if (!window.lampa_stats_plugin) {
        window.lampa_stats_plugin = true;
        wait();
    }
})();
