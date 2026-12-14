import { Component, ElementRef, viewChild, signal, output, OnDestroy } from '@angular/core';
@Component({
  selector: 'qr-scanner',
  template: ` <button (click)="active() ? stop() : start()">
      {{ active() ? 'Выключить камеру' : 'Сканировать QR' }}
    </button>
    <video #video muted playsinline [hidden]="!active()" style="width:100%;max-width:380px"></video>
    @if (error()) {
      <p role="alert">{{ error() }}</p>
    }`,
})
export class Scanner implements OnDestroy {
  video = viewChild.required<ElementRef<HTMLVideoElement>>('video');
  found = output<string>();
  active = signal(false);
  error = signal('');
  private stream?: MediaStream;
  private timer?: ReturnType<typeof setTimeout>;
  stop() {
    clearTimeout(this.timer);
    this.stream?.getTracks().forEach((t) => t.stop());
    this.active.set(false);
  }
  ngOnDestroy() {
    this.stop();
  }
  async start() {
    this.error.set('');
    this.active.set(true);
    try {
      const video = this.video().nativeElement;
      const scan = (await import('jsqr')).default;
      if (!this.active()) return;
      this.stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } } });
      if (!this.active()) {
        this.stop();
        return;
      }
      video.srcObject = this.stream;
      await video.play();
      const c = document.createElement('canvas'),
        ctx = c.getContext('2d', { willReadFrequently: true })!;
      const frame = () => {
        if (!this.active()) return;
        if (video.videoWidth && video.videoHeight) {
          c.width = video.videoWidth;
          c.height = video.videoHeight;
          ctx.drawImage(video, 0, 0);
          const result = scan(ctx.getImageData(0, 0, c.width, c.height).data, c.width, c.height);
          if (result) {
            this.stop();
            this.found.emit(result.data);
            return;
          }
        }
        this.timer = setTimeout(frame, 300);
      };
      frame();
    } catch {
      this.stop();
      this.error.set('Камера недоступна. Введите код вручную.');
    }
  }
}
