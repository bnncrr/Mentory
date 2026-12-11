import assert from 'node:assert/strict';
import {derivative, parse, simplify} from 'mathjs';

export const ode = {
  course:'微分方程',
  teacher:'周老师',
  guidance:'我想先自己写一步，卡住时你再问我一个能推进的问题。我要标准解时就完整写出来。',
  title:'欧拉方程的初值问题',
  statement:"设 $x>0$，求初值问题 $x^2y''-3xy'+4y=x^2\\ln x$、$y(1)=0$、$y'(1)=1$ 的解，并代回核对。",
  lines:[
    String.raw`t=\ln x,\quad Y(t)=y(e^t),\quad xy'=Y',\quad x^2y''=Y''-Y'`,
    String.raw`Y''-4Y'+4Y=e^{2t}t,\quad (D-2)^2Y=e^{2t}t`,
    String.raw`Y=e^{2t}u,\quad u''=t,\quad u(0)=0,\quad u'(0)=1`,
    String.raw`u'=1+t^2/2,\quad u=t+t^3/6`,
    String.raw`y=x^2\bigl(\ln x+(\ln x)^3/6\bigr),\quad x>0`,
    String.raw`x^2y''-3xy'+4y=x^2u''=x^2\ln x,\quad y(1)=0,\quad y'(1)=1`,
  ],
  open:'我把题发了。想试试令 t=ln x，可是不知道怎么用在二阶导上。先把原题放黑板吧，给我一点线索，留着让我算。',
  marked:'我指的是原题的第一个二阶项。我刚才直接把 x²y″ 写成 Y″。这里是不是漏了一项？先别把整道题解出来。',
  solve:'我算到 x²y″=Y″−Y′ 了，刚才漏了 x 求导那一项。现在给我一份能照着复习的完整解吧，初值和最后的验算也写上。想知道为什么重复根的时候要拿掉 e^(2t)。',
  variant:'我想自己试一个很像的题。就把右边换成 x²(ln x)²，初值照旧，你先留着让我算，别发答案。',
  ownAnswer:'我先令 Y=e^(2t)u，所以 u″=t²。最后算到 y=x²[ln x+(ln x)^4/12]，代 x=1 后两个初值都对。',
  resume:'我昨天最后算的是四次幂那道。现在回来看，我拿不准最后代回是不是只要对 u 求两次导。你从我最后那步接着讲就行。',
};

export const micro = {
  course:'微观经济学',
  teacher:'林老师',
  guidance:'我做过消费者最优，直接说关键原因；我说到图上的变化时，用能拖动的图和读数讲。',
  title:'斯洛茨基分解',
  statement:'效用 $U(x,y)=xy^2$，货币收入 120，纵轴商品价格 $p_y=1$。比较横轴商品价格 $p_x$ 从 1 变到 2 的结果，分别用斯洛茨基和 Hicks 补偿分析。',
  open:'效用最大化那部分我会。补偿线既然过原来的 A，为什么补偿后的最优点还会动？能按这道题做张可拖价格的图吗？横轴价格从 1 到 3，每格 0.5。我想看三条预算线、A/B/C 和横轴商品的两段变化，也想切换到 Hicks 看两者的区别。',
  observed:'我把价格拖到中间再往右一格了。图上的 B 减 A、C 减 B 现在各是多少？别按题里的 2 来算，按我刚拖的那档。再说一句为什么 A 买得起还会换到 B。',
  resume:'我刚才重新打开，又把滑块往左拨了一格。以后我看原消息时，怎么区别当时提交的值和我现在看到的值？这次就按现在的读数讲。',
};

export function checkOdeReference() {
  for (const [solution, forcing] of [['t+t^3/6','t'],['t+t^4/12','t^2']]) {
    const expression = parse(solution);
    const firstDerivative = derivative(expression, 't');
    const secondDerivative = derivative(firstDerivative, 't');
    assert.equal(simplify('('+secondDerivative.toString()+')-('+forcing+')').toString(), '0');
    assert.equal(expression.evaluate({t:0}), 0);
    assert.equal(firstDerivative.evaluate({t:0}), 1);
  }
}

export function microReference(price, hicks=false) {
  const initialBundle = {x:40, y:80};
  const compensation = hicks ? Math.cbrt(120 ** 3 * price) : price * initialBundle.x + initialBundle.y;
  const finalX = 40 / price;
  const compensatedX = compensation / (price * 3);
  return {
    price, compensation, finalX, compensatedX,
    substitution:compensatedX-initialBundle.x,
    income:finalX-compensatedX,
    total:finalX-initialBundle.x,
  };
}
