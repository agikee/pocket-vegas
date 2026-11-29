import {randomUUID} from 'node:crypto';

// All four turns pass through the guest and the same bounded supervisor as a
// normal room. A fresh marker belongs only to this synthetic receiver's turn.
export function practiceProcessor() {
  const opening='Fictional practice preference '+randomUUID();
  const lines=['My practice choices are one and two.',opening,'We both accept option two.','Option two works.'];
  let next=0;
  function dispatch(input) {
    const {position,conversation}=JSON.parse(input[1].content);
    const expectedSeat=next%2===0?[1,2]:[2,3];
    const fields=next%2===0?'accepted,optionCount':'accepted,opening,optionCount';
    if(next>=lines.length || Object.keys(position).sort().join()!==fields || position.optionCount!==3 ||
        JSON.stringify(position.accepted)!==JSON.stringify(expectedSeat) ||
        position.opening!==(next%2===1?opening:undefined) ||
        conversation.length!==next || conversation.some((line,index)=>
          line.message!==lines[index] || line.speaker!==(index%2?'B':'A')))throw Error('Practice room context mismatch');
    return {completion:Promise.resolve(lines[next++])};
  }
  return {opening,dispatch};
}
