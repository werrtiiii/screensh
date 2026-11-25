// A viewer can occur in at most one pair, regardless of its role. Optimize
// each small connected component exactly and bound the work for large rooms.
function planRelay(group, edges, originRoute) {
  const pairs = new Map();
  const adjacent = new Map(group.map(watch=>[watch,[]]));
  const byId = new Map(group.map(watch=>[watch.viewer,watch]));
  for (const [id,children] of edges) {
    const donor=byId.get(id);
    for (const child of children) {
      const weight=[1,Number(originRoute(child)==='relay'),
        Number(child.active?.publisher===id),children.length];
      const pair={donor,child,weight};
      adjacent.get(donor).push(pair);
      adjacent.get(child).push(pair);
    }
  }
  const compare=(a,b)=>a[0]-b[0] || a[1]-b[1] || a[2]-b[2] || a[3]-b[3];
  const sum=list=>list.reduce((total,pair)=>total.map((value,index)=>value+pair.weight[index]),[0,0,0,0]);
  const remaining=new Set(group);
  for (const root of remaining) {
    const component=[root];
    remaining.delete(root);
    for (const watch of component) {
      for (const pair of adjacent.get(watch)) {
        const other=pair.donor===watch?pair.child:pair.donor;
        if (remaining.delete(other)) component.push(other);
      }
    }
    let picked;
    if (component.length<=18) {
      const indices=new Map(component.map((watch,index)=>[watch,index]));
      const memo=new Map([[0,{weight:[0,0,0,0],pairs:[]}]]);
      function solve(mask) {
        if (memo.has(mask)) return memo.get(mask);
        const index=31-Math.clz32(mask&-mask), watch=component[index], rest=mask&~(1<<index);
        let best=solve(rest);
        for (const pair of adjacent.get(watch)) {
          const bit=1<<indices.get(pair.donor===watch?pair.child:pair.donor);
          if (!(rest&bit)) continue;
          const next=solve(rest&~bit), weight=next.weight.map((value,i)=>value+pair.weight[i]);
          if (compare(weight,best.weight)>0) best={weight,pairs:[pair,...next.pairs]};
        }
        memo.set(mask,best);
        return best;
      }
      picked=solve((1<<component.length)-1).pairs;
    } else {
      const options=component.flatMap(watch=>adjacent.get(watch).filter(pair=>pair.donor===watch))
        .sort((a,b)=>compare(b.weight,a.weight));
      function fill(base) {
        const occupied=new Map(), result=new Set();
        function add(pair) {
          occupied.set(pair.donor,pair); occupied.set(pair.child,pair); result.add(pair);
        }
        for (const pair of [...base,...options]) {
          if (!occupied.has(pair.donor) && !occupied.has(pair.child)) add(pair);
        }
        for (const pair of result) {
          const available=(watch,excluded)=>adjacent.get(watch).filter(edge=>{
            const other=edge.donor===watch?edge.child:edge.donor;
            return !occupied.has(other) && other!==excluded;
          }).sort((a,b)=>compare(b.weight,a.weight));
          const left=available(pair.donor,pair.child), right=available(pair.child,pair.donor);
          const other=(edge,watch)=>edge.donor===watch?edge.child:edge.donor;
          const first=left[0], second=right.find(edge=>first && other(edge,pair.child)!==other(first,pair.donor));
          const alternate=right[0] && left.find(edge=>other(edge,pair.donor)!==other(right[0],pair.child));
          if (!second && !alternate) continue;
          result.delete(pair);
          if (second) { add(first); add(second); }
          else { add(alternate); add(right[0]); }
        }
        return [...result];
      }
      const stable=fill(options.filter(pair=>pair.weight[2]));
      const greedy=fill([]);
      picked=compare(sum(greedy),sum(stable))>0 ? greedy : stable;
    }
    for (const {donor,child} of picked) pairs.set(child.viewer,donor.viewer);
  }
  return pairs;
}
module.exports={planRelay};
