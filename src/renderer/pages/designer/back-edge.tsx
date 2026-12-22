import { BaseEdge, type EdgeProps } from '@xyflow/react';

const R = 8;
/** A line that returns to an earlier step goes around the side instead of through the steps between. */
export function BackEdge({ id, sourceX: x1, sourceY: y1, targetX: x2, targetY: y2, markerEnd, style }: EdgeProps) {
  const side = Math.max(x1, x2) + 132;
  const [low, high] = [y1 + 16, y2 - 18];
  const path = [
    `M${x1} ${y1}V${low - R}Q${x1} ${low} ${x1 + R} ${low}`,
    `H${side - R}Q${side} ${low} ${side} ${low - R}`,
    `V${high + R}Q${side} ${high} ${side - R} ${high}`,
    `H${x2 + R}Q${x2} ${high} ${x2} ${high + R}V${y2}`,
  ].join('');
  return <BaseEdge id={id} path={path} markerEnd={markerEnd} style={style} />;
}
