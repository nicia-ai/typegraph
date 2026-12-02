import { requireDefined } from "../../utils/presence";

interface SearchFrame<Vertex> {
  readonly vertex: Vertex;
  readonly index: number;
  readonly neighbors: Iterator<Vertex>;
  lowlink: number;
}

/** Partitions a directed graph in linear time using an explicit DFS stack. */
export function findStronglyConnectedComponents<Vertex>(
  vertices: Iterable<Vertex>,
  outgoing: (vertex: Vertex) => Iterable<Vertex>,
): readonly (readonly Vertex[])[] {
  const components: Vertex[][] = [];
  // A missing entry is unvisited, a frame is active, and undefined is assigned.
  const visited = new Map<Vertex, SearchFrame<Vertex> | undefined>();
  const active: SearchFrame<Vertex>[] = [];
  const search: SearchFrame<Vertex>[] = [];

  function visit(vertex: Vertex): void {
    const index = visited.size;
    const frame = {
      vertex,
      index,
      lowlink: index,
      neighbors: outgoing(vertex)[Symbol.iterator](),
    };
    visited.set(vertex, frame);
    active.push(frame);
    search.push(frame);
  }

  for (const vertex of vertices) {
    if (visited.has(vertex)) continue;
    visit(vertex);

    while (search.length > 0) {
      const frame = requireDefined(search.at(-1));
      const neighbor = frame.neighbors.next();
      if (!neighbor.done) {
        if (visited.has(neighbor.value)) {
          const target = visited.get(neighbor.value);
          if (target !== undefined) {
            frame.lowlink = Math.min(frame.lowlink, target.index);
          }
        } else {
          visit(neighbor.value);
        }
        continue;
      }

      search.pop();
      const parent = search.at(-1);
      if (parent !== undefined) {
        parent.lowlink = Math.min(parent.lowlink, frame.lowlink);
      }
      if (frame.lowlink !== frame.index) continue;

      // A root closes the component at the top of the active stack.
      const component: Vertex[] = [];
      let member: SearchFrame<Vertex>;
      do {
        member = requireDefined(active.pop());
        visited.set(member.vertex, undefined);
        component.push(member.vertex);
      } while (member !== frame);
      components.push(component);
    }
  }

  return components;
}
