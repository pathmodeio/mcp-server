import type { ApiIntent } from './api-client.js';

/** Cloud graph response, kept separate from transport for web/MCP parity coverage. */
export function analyzeIntentGraph(
    intents: ApiIntent[],
    analysis: 'full' | 'critical-path' | 'risks' | 'status' = 'full',
) {
    const specMap = new Map(intents.map(i => [i.id, i]));
    const type = analysis || 'full';

    if (type === 'status') {
        const dist: Record<string, number> = { draft: 0, validated: 0, approved: 0, shipped: 0, verified: 0 };
        for (const i of intents) dist[i.status] = (dist[i.status] || 0) + 1;
        return { statusDistribution: dist, total: intents.length };
    }

    // Build dependency graph
    const specIds = new Set(intents.map(i => i.id));
    const forward = new Map<string, Set<string>>();
    const reverse = new Map<string, Set<string>>();
    for (const id of specIds) { forward.set(id, new Set()); reverse.set(id, new Set()); }
    for (const intent of intents) {
        for (const rel of intent.relations || []) {
            if (rel.type === 'depends_on' && specIds.has(rel.targetId)) {
                forward.get(intent.id)!.add(rel.targetId);
                reverse.get(rel.targetId)!.add(intent.id);
            }
        }
    }

    // Detect cycles (iterative DFS with neighbor iterators)
    const WHITE = 0, GRAY = 1, BLACK = 2;
    const color = new Map<string, number>();
    const parent = new Map<string, string | null>();
    const cycles: string[][] = [];
    for (const id of forward.keys()) color.set(id, WHITE);

    for (const startId of forward.keys()) {
        if (color.get(startId) !== WHITE) continue;
        // Each stack frame: [nodeId, iterator over its neighbors]
        const stack: [string, Iterator<string>][] = [];
        color.set(startId, GRAY);
        parent.set(startId, null);
        stack.push([startId, (forward.get(startId) || new Set()).values()]);

        while (stack.length > 0) {
            const [id, iter] = stack[stack.length - 1];
            const next = iter.next();

            if (!next.done) {
                const dep = next.value;
                if (color.get(dep) === WHITE) {
                    color.set(dep, GRAY);
                    parent.set(dep, id);
                    stack.push([dep, (forward.get(dep) || new Set()).values()]);
                } else if (color.get(dep) === GRAY) {
                    // Back edge — extract cycle from parent chain
                    const cycle: string[] = [dep];
                    let cur = id;
                    while (cur !== dep) { cycle.push(cur); cur = parent.get(cur)!; }
                    cycle.push(dep);
                    cycle.reverse();
                    cycles.push(cycle);
                }
            } else {
                // All neighbors explored — mark finished
                color.set(id, BLACK);
                stack.pop();
            }
        }
    }

    // Critical path (longest path via topo sort)
    let criticalPath: string[] = [];
    if (cycles.length === 0) {
        const topoInDegree = new Map<string, number>();
        for (const id of specIds) topoInDegree.set(id, (forward.get(id) || new Set()).size);
        const queue: string[] = [];
        for (const [id, deg] of topoInDegree) { if (deg === 0) queue.push(id); }
        const dist = new Map<string, number>();
        const prev = new Map<string, string | null>();
        for (const id of specIds) { dist.set(id, 1); prev.set(id, null); }
        while (queue.length > 0) {
            const id = queue.shift()!;
            for (const dep of reverse.get(id) || new Set()) {
                const newDist = dist.get(id)! + 1;
                if (newDist > dist.get(dep)!) { dist.set(dep, newDist); prev.set(dep, id); }
                topoInDegree.set(dep, topoInDegree.get(dep)! - 1);
                if (topoInDegree.get(dep) === 0) queue.push(dep);
            }
        }
        let maxDist = 0, endNode: string | null = null;
        for (const [id, d] of dist) { if (d > maxDist) { maxDist = d; endNode = id; } }
        if (endNode) {
            let cur: string | null = endNode;
            while (cur) { criticalPath.push(cur); cur = prev.get(cur) || null; }
            criticalPath.reverse();
        }
    }

    // Bottlenecks
    const bottlenecks: { id: string; title: string; dependentCount: number; status: string }[] = [];
    for (const [id, dependents] of reverse) {
        if (dependents.size >= 3) {
            const spec = specMap.get(id);
            bottlenecks.push({ id, title: spec?.title || 'Untitled', dependentCount: dependents.size, status: spec?.status || 'unknown' });
        }
    }

    // Orphans
    const orphans: string[] = [];
    for (const intent of intents) {
        const hasRelations = intent.relations && intent.relations.length > 0;
        const isTargeted = intents.some(i => i.relations?.some(r => r.targetId === intent.id));
        if (!hasRelations && !isTargeted) orphans.push(intent.id);
    }

    // Status distribution
    const statusDist: Record<string, number> = { draft: 0, validated: 0, approved: 0, shipped: 0, verified: 0 };
    for (const i of intents) statusDist[i.status] = (statusDist[i.status] || 0) + 1;

    if (type === 'critical-path') {
        const pathDetails = criticalPath.map(id => {
            const s = specMap.get(id);
            return { id, title: s?.title || 'Untitled', status: s?.status || 'unknown' };
        });
        return { criticalPath: pathDetails, length: criticalPath.length };
    }

    if (type === 'risks') {
        const risks: { type: string; severity: string; message: string }[] = [];
        for (const cycle of cycles) {
            const names = cycle.slice(0, -1).map(id => specMap.get(id)?.title || 'Untitled');
            risks.push({ type: 'cycle', severity: 'critical', message: `Circular dependency: ${names.join(' \u2192 ')}` });
        }
        for (const b of bottlenecks) {
            const isDraft = b.status === 'draft' || b.status === 'validated';
            risks.push({ type: 'bottleneck', severity: isDraft ? 'critical' : 'warning', message: `"${b.title}" blocks ${b.dependentCount} intents${isDraft ? ` and is still ${b.status}` : ''}` });
        }
        return { risks };
    }

    // Full analysis
    const result = {
        summary: { total: intents.length, statusDistribution: statusDist },
        criticalPath: criticalPath.map(id => {
            const s = specMap.get(id);
            return { id, title: s?.title || 'Untitled', status: s?.status || 'unknown' };
        }),
        cycles: cycles.map(c => c.slice(0, -1).map(id => ({ id, title: specMap.get(id)?.title || 'Untitled' }))),
        bottlenecks,
        orphanCount: orphans.length,
    };

    return result;
}
