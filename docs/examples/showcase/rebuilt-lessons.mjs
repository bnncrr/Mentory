export const advisorOpening = '我在这四门课里各留了一道题准备复习。周三只有四十分钟，我想先完整做完微分方程那道，再留十分钟回看。你帮我把这一件事记进安排就行。';

export const rebuiltLessons = {
  ode: {
    name:'微分方程',
    title:'欧拉方程与两个初值',
    statement:String.raw`求 $x>0$ 上满足 $x^2y''-3xy'+4y=x^2\ln x$、$y(1)=0$、$y'(1)=1$ 的解。写出换元过程，并代回核对原式和两项初值。`,
    open:'我卡在这题一开始。令 t=ln x 之后，我直接把 x²y″ 当成 Y″，代回去对不上。你把原题放黑板，指我一下先该看哪儿，留着我自己算。',
    follow:'我圈的是二阶导那一项。顺着 y′=Y′/x 往下求导，我得到 x²y″=Y″−Y′，之前漏了对 1/x 求导。现在我想看完整标准解，沿用这张题页，把初值和代回都写全。重复根那里为什么能把 e^(2t) 提出去，聊天里给我讲清楚。',
    close:'我又把右边换成 x²(ln x)²，初值照旧自己做了一遍。换元后我算到 u″=t²，得 y=x²[ln x+(ln x)^4/12]。我知道初值对，但不知道整条原式怎么最快验。你帮我只看这一步。',
  },
  micro: {
    name:'微观经济学',
    title:'价格变化后的补偿与最优束',
    statement:String.raw`消费者的效用为 $U(x,y)=xy^2$，收入为 $120$，纵轴商品价格 $p_y=1$。横轴商品价格 $p_x$ 从 $1$ 升至 $2$。用斯洛茨基补偿分解横轴商品的需求变化，对照 Hicks 补偿。`,
    open:'效用最大化我会。我真正没转过来的是：补偿线过原来的 A，为什么新的补偿最优点还会换？能给我一张黑板上可以拖着看的图吗？横轴商品价格从 1 到 3，每半格一个值。想让三条预算线、A/B/C 三个点和两段效应的数字一起变，能切到 Hicks 看一眼更好。',
    follow:'我把价格从 2 又往右拨了一格。按我刚才发出去那张图，B 减 A 和 C 减 B 各是多少？那条补偿线现在为什么仍然过 A？你就结合这一档说。',
  },
  probability: {
    name:'概率统计',
    title:'抽盒与不放回条件概率',
    statement:'盒甲中有 2 个红球和 1 个蓝球，盒乙中有 1 个红球和 2 个蓝球。先等概率选一个盒，再从选中的盒里不放回地抽 2 个球。已知抽到的两个球中至少有一个红球。求所选为盒甲的条件概率，以及两个球都红的条件概率。',
    open:'这题我按颜色写出 RR、RB、BR、BB，想把 BB 划掉再把剩下的三种平分。但不用看书我也觉得不对，因为甲乙两个盒不一样。你把完整题和规矩写到黑板，按两层抽样把分母算清楚，我想知道错在什么时候开始平分。',
    follow:'明白了，RB 在两只盒里都能出来，RR 却不行。如果抽盒改成甲一份、乙两份，我这次 P(甲∣至少一红) 算到 3/7。两红那一问我还是拿不准分母能不能直接沿用，帮我对这两步。',
    verify:'你最后又说了一句用以前的 10 作分母会得到 3/5，我怕把两红那问也混进来。按现在的权重，两问的分子和最后的分数各是什么？把容易混的那一句纠正一下就好。',
  },
  accounting: {
    name:'财务会计',
    title:'赊销与跨期收款的对账',
    statement:'3 月提供并验收一项服务，应收 12,000 元，当期结转已付款库存耗材成本 5,000 元。3 月收到客户 3,000 元，4 月收到余款 9,000 元。忽略税费及其他业务。列出相关分录，比较两期对利润、经营现金流和期末应收余额的影响。',
    open:'我把阿姨店里的记账改编成题了。最容易混的是：3 月只收到 3000，为什么算出来已经有 7000 利润？帮我按日期在黑板把分录和两个月的表列清楚，尤其别把当期用掉的库存又算成当期付钱。',
    follow:'那如果 4 月最后只收回 8000，剩下 1000 到月底还欠着，而且没计提坏账，我把当月那条分录改成借银行存款 8000、贷应收账款 8000。这样 3 月利润和 4 月利润要不要跟着变？',
  },
};

export function microOracle(price, hicks=false) {
  const compensation=hicks?120*Math.cbrt(price):40*price+80;
  const before=40, after=120/(3*price), compensated=compensation/(3*price);
  return {price,compensation,substitution:compensated-before,income:after-compensated,total:after-before};
}

export function probabilityOracle(priorA) {
  let event=0, eventAndA=0, doubleRed=0;
  for (const [balls,weight,isA] of [['RRB',priorA,true],['RBB',1-priorA,false]]) {
    for (let first=0;first<balls.length;first++) {
      for (let second=0;second<balls.length;second++) {
        if (first===second || balls[first]+balls[second]==='BB') continue;
        event+=weight/6;
        if (isA) eventAndA+=weight/6;
        if (balls[first]+balls[second]==='RR') doubleRed+=weight/6;
      }
    }
  }
  return {event, selectedA:eventAndA/event, doubleRed:doubleRed/event};
}
