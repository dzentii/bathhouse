import { TestBed } from '@angular/core/testing';
import { describe, expect, it } from 'vitest';
import { SeatMap } from './seat-map';

describe('Seat markers', () => {
  it('enlarges the squares at fixed centres without zooming or editing the plan', () => {
    const fixture = TestBed.createComponent(SeatMap);
    fixture.componentRef.setInput('editable', true);
    const resources = [80, 140, 180].map((x, i) => ({
      x, y: 80, id: String(i), label: String(i), width: 20, height: 20, rotation: 0, row: '',
    }));
    fixture.componentRef.setInput('plan', { width: 1000, height: 1000, elements: [], resources });
    fixture.detectChanges();
    const svg: SVGSVGElement = fixture.nativeElement.querySelector('svg');
    expect(svg.style.width).toBe('100%');
    expect(svg.style.minWidth).toBe('480px');
    expect(svg.getAttribute('viewBox')).toBe('0 0 1000 1000');
    expect(svg.querySelector('g')?.getAttribute('transform')).toBe('translate(80 80) rotate(0)');
    const widths = () => Array.from(svg.querySelectorAll('rect'), r => Number(r.getAttribute('width')));
    expect(widths()).toEqual([52, 34, 34]);
    fixture.componentRef.setInput('list', false);
    fixture.detectChanges();
    expect(widths()).toEqual([52, 34, 34]);
    expect(resources.map(s => s.width)).toEqual([20, 20, 20]);
    const moved = resources.map((s, i) => i === 2 ? { ...s, x: 300 } : s);
    fixture.componentRef.setInput('plan', { width: 1000, height: 1000, elements: [], resources: moved });
    fixture.detectChanges();
    expect(widths()).toEqual([52, 52, 52]);
  });
  it('fits a compact layout on mobile and includes rotated landmarks', () => {
    const fixture = TestBed.createComponent(SeatMap);
    const resources = [10, 30, 50, 70].map((x, i) => ({
      x, y: 15, id: String(i), label: String(i), width: 20, height: 20, rotation: 0, row: '',
    }));
    const plan = { width: 1000, height: 1000, elements: [], resources };
    fixture.componentRef.setInput('plan', plan);
    fixture.detectChanges();
    const svg: SVGSVGElement = fixture.nativeElement.querySelector('svg');
    expect(svg.getAttribute('viewBox')).toBe('-10 -25 100 80');
    expect(parseInt(svg.style.minWidth)).toBeLessThan(320);
    fixture.componentRef.setInput('plan', { ...plan, elements: [
      { id: 'exit', kind: 'exit', x: 90, y: 150, width: 100, height: 15, rotation: 90 },
    ] });
    fixture.detectChanges();
    const [, top, , height] = svg.getAttribute('viewBox')!.split(' ').map(Number);
    expect(top + height).toBeGreaterThan(200);
    expect(resources[0].x).toBe(10);
  });
});
